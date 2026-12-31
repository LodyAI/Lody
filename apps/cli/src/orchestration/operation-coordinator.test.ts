import { SessionExecutionService } from '../session/session-execution-service';
import { Cause, Effect, Exit, FiberMap, Semaphore } from 'effect';
import { CoordinatorWorkflow } from './coordinator-workflow';
import { progressIsSettled } from './coordinator-model';
import { operationInboxCompletion } from './inbox/rules';
import type { InboxBatch } from './inbox/model';
import type { CoordinatorActivity } from './coordinator-activity';
import type { CoordinatorHistory, CoordinatorPorts } from './coordinator-ports';
import { OperationRepository } from './operation-repository';
import { operationRepositoryLayer } from './platform/operations';
import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withHistoryPort } from '../../tests/history-port-fixture';
import {
  blockRebuild,
  nativeAssistant,
  nativeFixture,
  nativeUser,
  registerRoostNativeBackendSuite,
} from '../../tests/roost-session-backend-test-helpers';
import { RoostDispatchIndex } from '../session/roost-dispatch-index';

import { LoroDoc } from 'loro-crdt';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getAgentConfigRoomId,
  getSessionRoomId,
  LODY_MAX_CHAIN_DEPTH,
  machineFlockKeys,
  OperationCompletionContentSchema,
  type AgentConfigMeta,
  type MachineId,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';

import { projectTurnAttention, type TurnResultAudience } from '@lody/shared/notifications';
import { batchHistoryMembers } from './inbox/model';
import { buildDirectChildCompletionOperationId } from './inbox/sqlite';
import { LodyOperationCoordinator } from './operation-coordinator';
import { LodyOperationStore } from './operation-store';

const queuedResults = (store: LodyOperationStore, workspaceId: WorkspaceId) =>
  (store as unknown as { db: Database.Database }).db
    .prepare(
      'SELECT session_id AS requesterSessionId,operation_id AS operationId,consumed FROM inbox_results WHERE workspace_id=? AND consumed=0 ORDER BY sequence'
    )
    .all(workspaceId);

const roots = new Set<string>();
const TEST_NOW_MS = Date.parse('2026-07-20T00:00:00Z');

class StoreWatch extends EventEmitter {
  closed = false;
  constructor(readonly change: (filename: string | Buffer | null) => void) {
    super();
  }
  close() {
    this.closed = true;
  }
}

const makeHarness = async (options?: {
  roost?: {
    target: import('../lib/loro/doc').SessionDocument;
    requester: import('../lib/loro/doc').SessionDocument;
  };
  beforeWatch?: () => void;
  beforeStoreOpen?: () => void;
  beforeActivate?: () => void;
  onAvailabilityChange?: (message: string | undefined) => void;
  deadlineAt?: string;
  author?: import('@lody/shared').AgentMessageAuthor;
  requesterArchived?: boolean;
  pendingUser?: boolean;
  busy?: boolean;
  activeTurnId?: string;
  agentConfigId?: string;
  continuationInputConfig?: Record<string, unknown>;
  configurationSyncSucceeds?: boolean;
  configurationSync?: () => Promise<boolean>;
  beforeTurnClaim?: () => Promise<void>;
  afterTurnComplete?: () => void;
  beforeTargetMetaRead?: () => Promise<void>;
  now?: () => number;
  machineAgentConfig?: AgentConfigMeta;
  legacyAgentConfig?: AgentConfigMeta;
  resolveUserFails?: boolean;
  targetInputDurable?: boolean;
  acceptedInputDurable?: boolean;
  materializationFailuresBeforeSuccess?: number;
  materializationWritesBeforeFailure?: boolean;
  materializationWritesDocBeforeFailure?: boolean;
  historyFailuresBeforeSuccess?: number;
  beforeRequesterHistoryWrite?: () => Promise<void>;
  materializeTargetOverride?: () => Promise<void>;
  confirmTargetReadable?: (docId: string, reason: string) => Promise<void>;
  operationKind?: 'session_create' | 'session_create_many' | 'session_chat' | 'session_chat_many';
  failProgressHistoryWrites?: boolean;
  progressHistoryFailures?: number;
  failProgressFlush?: boolean;
  targetDocSync?: () => Promise<{
    history?: SessionHistoryInput[];
    meta?: SessionMeta;
  } | void>;
  workerBootId?: string;
}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lody-operation-coordinator-'));
  roots.add(root);
  const storePath = path.join(root, 'operations.sqlite3');
  const workspaceId = 'workspace-1' as WorkspaceId;
  const machineId = 'machine-1' as MachineId;
  const requesterSessionId = options?.roost?.requester.sessionId ?? ('requester-1' as SessionId);
  const targetSessionId = options?.roost?.target.sessionId ?? ('target-1' as SessionId);
  const targetInputDurable = options?.targetInputDurable ?? true;
  const histories = new Map<SessionId, SessionHistoryInput[]>([
    [requesterSessionId, []],
    [
      targetSessionId,
      targetInputDurable
        ? [
            {
              id: 'turn-1',
              role: 'user',
              timestamp: '2026-07-20T00:00:00.000Z',
              items: [{ type: 'text', text: 'work' }],
              fileDiff: [],
              status: 'pending',
            },
          ]
        : [],
    ],
  ]);
  const targetMeta = {
    id: targetSessionId,
    createdAt: '2026-07-19T00:00:00.000Z',
    ...(options?.roost ? { historyBackend: 'roost' } : {}),
    workspaceId,
    machineId,
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    ...(targetInputDurable ? { latestUserMsgId: 'turn-1' } : {}),
  } as SessionMeta;
  const metas = new Map<SessionId, SessionMeta>([
    [
      requesterSessionId,
      {
        id: requesterSessionId,
        createdAt: '2026-07-19T00:00:00.000Z',
        ...(options?.roost ? { historyBackend: 'roost' } : {}),
        workspaceId,
        machineId,
        userId: 'user-1',
        cliType: 'builtin',
        agentType: 'codex',
        isArchived: options?.requesterArchived ?? false,
      } as SessionMeta,
    ],
    ...(targetInputDurable ? ([[targetSessionId, targetMeta]] as const) : []),
  ]);
  const subscribers = new Map<SessionId, Set<() => void>>();
  let historyUpdateAttempt = 0;
  let remainingProgressHistoryFailures = options?.progressHistoryFailures ?? 0;
  const flushRepo = async () => {
    if (options?.failProgressFlush) throw new Error('flush unavailable');
  };
  const sessionDoc = (sessionId: SessionId) =>
    withHistoryPort({
      mirror: {
        subscribe: (callback: () => void) => {
          const set = subscribers.get(sessionId) ?? new Set();
          set.add(callback);
          subscribers.set(sessionId, set);
          return () => set.delete(callback);
        },
      },
      // `subscribeSessionChanges` needs the session-data surface; the fake drives
      // change notification through its own `mirror.subscribe` set above.
      sessionData: {
        history: {
          count: async () => 0,
          readAt: async () => ({ state: 'missing' as const }),
          readTurn: async (turnId: string) => {
            const turn = (histories.get(sessionId) ?? []).find((entry) => entry.id === turnId);
            return turn ? { state: 'ready' as const, turn } : { state: 'missing' as const };
          },
          readRange: async () => [],
          readDirectory: async () => [],
          observe: (listener: () => void) => {
            const set = subscribers.get(sessionId) ?? new Set();
            set.add(listener);
            subscribers.set(sessionId, set);
            return { initial: Promise.resolve([]), unsubscribe: () => set.delete(listener) };
          },
        },
        commands: {},
        durability: { waitDurable: async () => {} },
      },
      getHistory: () => histories.get(sessionId) ?? [],
      updateHistory: async (update: (history: SessionHistoryInput[]) => SessionHistoryInput[]) => {
        const current = histories.get(sessionId) ?? [];
        const next = update(current);
        if (sessionId === requesterSessionId) {
          await options?.beforeRequesterHistoryWrite?.();
          historyUpdateAttempt += 1;
          if (historyUpdateAttempt <= (options?.historyFailuresBeforeSuccess ?? 0)) {
            throw new Error('transient history write failure');
          }
        }
        const progressItems = (history: SessionHistoryInput[]) =>
          history.flatMap(
            (entry) => entry.items?.filter((item) => item.type === 'operation_progress') ?? []
          );
        if (
          sessionId === requesterSessionId &&
          JSON.stringify(progressItems(next)) !== JSON.stringify(progressItems(current)) &&
          (options?.failProgressHistoryWrites === true || remainingProgressHistoryFailures > 0)
        ) {
          remainingProgressHistoryFailures = Math.max(0, remainingProgressHistoryFailures - 1);
          throw new Error('progress history unavailable');
        }
        histories.set(sessionId, next);
      },
      ...(targetInputDurable || options?.failProgressFlush === true
        ? { flushLocalWrites: flushRepo }
        : {}),
    });
  const flockRows = options?.machineAgentConfig
    ? [
        {
          key: machineFlockKeys.agentConfig(options.machineAgentConfig.id),
          value: options.machineAgentConfig,
        },
      ]
    : [];
  const flockScan = vi.fn((scanOptions?: { prefix?: readonly unknown[] }) => {
    const prefix = scanOptions?.prefix;
    return prefix
      ? flockRows.filter((row) => prefix.every((part, index) => row.key[index] === part))
      : flockRows;
  });
  const openFlockDoc = vi.fn(async () => ({ flock: { scan: flockScan } }));
  const getRepoMeta = vi.fn(() => {
    throw new Error('Inbox configuration lookup must not enumerate repo meta');
  });
  const getDocMeta = vi.fn(async (roomId: string) => {
    if (
      options?.legacyAgentConfig &&
      getAgentConfigRoomId(options.legacyAgentConfig.id) === roomId
    ) {
      return { meta: options.legacyAgentConfig };
    }
    if (roomId === getSessionRoomId(targetSessionId)) await options?.beforeTargetMetaRead?.();
    const sessionId = [...metas.keys()].find((candidate) => getSessionRoomId(candidate) === roomId);
    if (!sessionId) return undefined;
    const meta = metas.get(sessionId);
    return meta ? { meta } : undefined;
  });
  const repo = {
    flush: flushRepo,
    watch: () => ({ unsubscribe: vi.fn() }),
    getDocMeta,
    getMeta: getRepoMeta,
    openFlockDoc,
  };
  let pendingUser = options?.pendingUser ?? false;
  let busy = options?.busy ?? false;
  const continueSession = vi.fn(
    async (
      message: unknown,
      dispatch?: {
        inboxBatch?: import('./inbox/model').InboxBatch;
        notificationAudience?: TurnResultAudience;
      }
    ) => {
      const typedMessage = message as { sessionId: SessionId; userTurnId: string };
      await options?.beforeTurnClaim?.();
      const assistantTurnId = `assistant:${typedMessage.userTurnId}`;
      const batch = dispatch?.inboxBatch;
      const executionStore = batch
        ? new LodyOperationStore(storePath, () => TEST_NOW_MS)
        : undefined;
      if (batch && executionStore) {
        expect(executionStore.inbox.begin(batch, assistantTurnId)).toBe(true);
        expect(executionStore.inbox.fence(batch, assistantTurnId)).toBe(true);
        for (const member of batchHistoryMembers(batch, executionStore.inbox.members(batch))) {
          OperationCompletionContentSchema.parse(member);
        }
      }
      histories.set(typedMessage.sessionId, [
        ...(histories.get(typedMessage.sessionId) ?? []),
        {
          id: assistantTurnId,
          role: 'assistant',
          userTurnId: typedMessage.userTurnId,
          timestamp: '2026-07-20T00:00:01.000Z',
          items: [{ type: 'text', text: 'continued' }],
          fileDiff: [],
          finished: true,
        },
      ]);
      if (batch && executionStore) {
        executionStore.inbox.settle(batch, 'settled');
        executionStore.inbox.release({ ...batch, executionId: assistantTurnId, outcome: 'normal' });
        executionStore.close();
      }
      options?.afterTurnComplete?.();
    }
  );
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const syncMachineFlockDoc = vi.fn(
    async () =>
      await (options?.configurationSync?.() ??
        Promise.resolve(options?.configurationSyncSucceeds ?? true))
  );
  const syncRemoteDocOrThrow = vi.fn(async (docId: string) => {
    if (docId !== getSessionRoomId(targetSessionId)) return;
    const synced = await options?.targetDocSync?.();
    if (synced?.history) histories.set(targetSessionId, synced.history);
    if (synced?.meta) metas.set(targetSessionId, synced.meta);
  });
  const storeLifecycle = { opened: 0, closed: 0 };
  const openedStores: LodyOperationStore[] = [];
  let attachedInbox: unknown;
  const storeFactory = () => {
    options?.beforeStoreOpen?.();
    storeLifecycle.opened += 1;
    const factoryStore = new LodyOperationStore(storePath, options?.now ?? (() => TEST_NOW_MS));
    openedStores.push(factoryStore);
    const activate = factoryStore.inbox.activate.bind(factoryStore.inbox);
    factoryStore.inbox.activate = (activatedWorkspaceId, owner) => {
      options?.beforeActivate?.();
      activate(activatedWorkspaceId, owner);
    };
    const close = factoryStore.close.bind(factoryStore);
    factoryStore.close = () => {
      storeLifecycle.closed += 1;
      close();
    };
    return factoryStore;
  };
  const resolveUser = vi.fn(async (userId: string) => {
    if (options?.resolveUserFails) {
      throw new Error('convex unreachable');
    }
    return { id: userId, name: 'Ada Lovelace', email: 'ada@example.com' };
  });
  const watchers: StoreWatch[] = [];
  let materializationAttempt = 0;
  const materializeTarget = vi.fn(async () => {
    if (options?.materializeTargetOverride) {
      await options.materializeTargetOverride();
      return;
    }
    if (targetInputDurable) {
      throw new Error('target should already be durable');
    }
    materializationAttempt += 1;
    const shouldFail =
      materializationAttempt <= (options?.materializationFailuresBeforeSuccess ?? 0);
    if (
      !shouldFail ||
      options?.materializationWritesBeforeFailure === true ||
      options?.materializationWritesDocBeforeFailure === true
    ) {
      metas.set(targetSessionId, {
        ...targetMeta,
        ...(!shouldFail || options?.materializationWritesBeforeFailure === true
          ? { latestUserMsgId: 'turn-1' }
          : {}),
      });
      histories.set(targetSessionId, [
        {
          id: 'turn-1',
          role: 'user',
          timestamp: '2026-07-20T00:00:00.000Z',
          items: [{ type: 'text', text: 'work' }],
          fileDiff: [],
          status: 'pending',
        },
      ]);
    }
    if (shouldFail) throw new Error('transient Streams failure');
  });
  const coordinatorOptions: ConstructorParameters<typeof LodyOperationCoordinator>[0] = {
    workspaceId,
    machineId,
    userId: 'user-1',
    userResolver: { resolve: resolveUser },
    workspaceDocument: {
      repo,
      getOrCreateSessionDoc: async (sessionId: SessionId) =>
        options?.roost
          ? sessionId === targetSessionId
            ? options.roost.target
            : options.roost.requester
          : sessionDoc(sessionId),
      syncRemoteDocOrThrow,
      syncMachineFlockDoc,
    } as never,
    executionService: {
      quiesceInboxExecutions: () => {
        busy = false;
      },
      setOperationInbox: (inbox: unknown) => {
        attachedInbox = inbox;
      },
      getExecutionSnapshot: () => ({
        hasActiveTurn: busy,
        ...(busy && options?.activeTurnId ? { activeTurnId: options.activeTurnId } : {}),
      }),
      continueSession,
    } as never,
    dispatchWatcher: { hasPendingDispatch: () => pendingUser } as never,
    logger: logger as never,
    storeFactory,
    onAvailabilityChange: options?.onAvailabilityChange,
    storePath,
    now: options?.now ?? (() => TEST_NOW_MS),
    ...(options?.workerBootId ? { workerBootId: options.workerBootId } : {}),
    operationStoreWatchFactory: (_directory, onChange) => {
      options?.beforeWatch?.();
      const watcher = new StoreWatch(onChange);
      watchers.push(watcher);
      return watcher;
    },
    materializeTarget,
    confirmTargetReadable: options?.confirmTargetReadable,
  };
  const coordinator = new LodyOperationCoordinator(coordinatorOptions);
  const store = new LodyOperationStore(storePath, () => TEST_NOW_MS);
  store.accept({
    workspaceId,
    ownerMachineId: machineId,
    requesterSessionId,
    requesterUserId: 'user-1',
    operationId: 'review-round-1',
    ...(options?.author ? { author: options.author } : {}),
    kind: options?.operationKind ?? 'session_chat',
    canonicalCommand: { sessionId: targetSessionId, prompt: 'work' },
    frozenContinuationConfig: {
      ...(options?.author ? { sourceTurnId: options.author.turnId } : {}),
      ...(options?.agentConfigId ? { agentConfigId: options.agentConfigId } : {}),
      inputConfig: options?.continuationInputConfig ?? {
        cliType: 'builtin',
        agentType: 'codex',
        chainDepth: 0,
      },
    },
    initiatorChainDepth: 0,
    createdAt: '2026-07-19T00:00:00.000Z',
    deadlineAt: options?.deadlineAt ?? '2026-07-21T00:00:00.000Z',
    items: [
      {
        status: 'active',
        target: { sessionId: targetSessionId, userTurnId: 'turn-1' },
        inputDurable: options?.acceptedInputDurable ?? targetInputDurable,
      },
    ],
  });
  store.close();
  return {
    coordinator,
    coordinatorOptions,
    continueSession,
    resolveUser,
    histories,
    metas,
    requesterSessionId,
    targetSessionId,
    storePath,
    storeLifecycle,
    openedStores,
    getAttachedInbox: () => attachedInbox,
    isBusy: () => busy,
    syncMachineFlockDoc,
    syncRemoteDocOrThrow,
    flockScan,
    getDocMeta,
    getRepoMeta,
    openFlockDoc,
    logger,
    materializeTarget,
    notifyTargetHistory: () => {
      for (const callback of subscribers.get(targetSessionId) ?? []) callback();
    },
    setProgressWriteFailures: (count: number) => {
      remainingProgressHistoryFailures = count;
    },
    watchers,
    watcherAt: (index: number) => {
      const watcher = watchers[index];
      if (!watcher) throw new Error(`Missing watch at index ${index}`);
      return watcher;
    },
    triggerOperationStoreWake: () => watchers.at(-1)?.change(path.basename(storePath)),
    setPendingUser: (value: boolean) => {
      pendingUser = value;
    },
    setBusy: (value: boolean) => {
      busy = value;
    },
  };
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
});

describe('Roost target settlement', () => {
  registerRoostNativeBackendSuite();

  it.each([
    ['continued:next', 'delivery_unknown', 'failed'],
    ['continued:next', 'handled', 'succeeded'],
    ['pending', 'handled', 'active'],
    ['continued:next', 'failed', 'failed'],
    ['continued:next', 'canceled', 'cancelled'],
    ['continued:absent', 'handled', 'active'],
    ['continued:turn-1', 'handled', 'active'],
    ['final', 'failed', 'succeeded'],
  ] as const)(
    'resolves a %s reply with %s successor from the primary after ledger eviction',
    async (workEnd, status, expected) => {
      const { backend, doc, close } = await nativeFixture();
      const requester = await nativeFixture();
      const h = await makeHarness({ roost: { target: doc, requester: requester.doc }, busy: true });
      const store = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      try {
        await backend.appendHistoryTurn({ ...nativeUser('turn-1'), status: 'handled' });
        await backend.appendHistoryTurn({
          ...nativeAssistant('partial'),
          userTurnId: 'turn-1',
          finished: true,
          workEnd,
          items: [{ type: 'text', text: 'partial' }],
        });
        await backend.appendHistoryTurn({ ...nativeUser('next'), status });
        await backend.appendHistoryTurn({
          ...nativeAssistant('end'),
          userTurnId: 'next',
          finished: true,
          workEnd: 'final',
        });
        if (workEnd === 'final') {
          // Even an applied provider ACK cannot manufacture a handoff.
          const meta = h.metas.get(h.targetSessionId)!;
          h.metas.set(h.targetSessionId, {
            ...meta,
            steerOperationLedger: {
              'steer:next': {
                operationId: 'steer:next',
                userTurnId: 'next',
                expectedTurnId: 'partial',
                phase: 'submitted',
                delivery: 'applied',
                status: 'processing',
                cancellationPolicy: 'preserve',
                updatedAt: TEST_NOW_MS,
              },
            },
          });
        }
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          Error('index disabled')
        );
        h.coordinator.start();
        await h.coordinator.idle();
        const item = store.get(h.requesterSessionId, 'review-round-1')?.items[0];
        expect(item).toMatchObject({
          status: expected,
          ...(expected === 'succeeded'
            ? { assistantTurnId: workEnd === 'final' ? 'partial' : 'end' }
            : {}),
        });
        expect(
          await requester.backend.readTurn(
            `operation-progress:${h.requesterSessionId}:review-round-1`
          )
        ).toMatchObject({
          turn: { items: [{ items: [{ status: expected === 'active' ? 'running' : expected }] }] },
        });
      } finally {
        await h.coordinator.stop();
        store.close();
        await requester.close();
        await close();
      }
    }
  );

  it.each([
    ['during-read', 'failed', 'failed'],
    ['second-hop', 'canceled', 'cancelled'],
    ['reply-first', 'failed', 'failed'],
    ['reply-first', 'handled', 'succeeded'],
  ] as const)('follows the last applied steer (%s) through %s', async (order, verdict, result) => {
    const { backend, doc, close } = await nativeFixture();
    const requester = await nativeFixture();
    const h = await makeHarness({ roost: { target: doc, requester: requester.doc }, busy: true });
    const store = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
    const operation = () => store.get(h.requesterSessionId, 'review-round-1');
    const progress = () =>
      requester.backend.readTurn(`operation-progress:${h.requesterSessionId}:review-round-1`);
    const handoff = (from: string, to: string) => {
      const meta = h.metas.get(h.targetSessionId);
      if (!meta) throw new Error('Missing target');
      const id = `steer:${to}`;
      h.metas.set(h.targetSessionId, {
        ...meta,
        steerOperationLedger: {
          ...meta.steerOperationLedger,
          [id]: {
            operationId: id,
            userTurnId: to,
            expectedTurnId: `assistant:${from}`,
            cancellationPolicy: 'promote',
            phase: 'submitted',
            delivery: 'applied',
            status: 'processing',
            updatedAt: TEST_NOW_MS,
          },
        },
      });
    };
    const reply = (userTurnId: string, finished: boolean) =>
      backend.appendHistoryTurn({
        ...nativeAssistant(`assistant:${userTurnId}`),
        userTurnId,
        finished,
      });
    const setStatus = (turnId: string, status: 'handled' | 'failed' | 'canceled') =>
      backend.applyHistoryAction({ kind: 'user-status', turnId, status });
    try {
      const current = order === 'second-hop' ? 'middle' : 'turn-1';
      if (current === 'middle') {
        await backend.appendHistoryTurn({ ...nativeUser('turn-1'), status: 'handled' });
        await reply('turn-1', true);
        handoff('turn-1', current);
      }
      await backend.appendHistoryTurn({ ...nativeUser(current), status: 'processing' });
      await reply(current, false);
      const advance = async () => {
        handoff(current, 'next');
        await backend.applyHistoryAction({
          kind: 'finish-assistant',
          turnId: `assistant:${current}`,
          endedAt: 37,
        });
        await setStatus(current, 'handled');
        if (order === 'reply-first') await reply('next', true);
        await backend.appendHistoryTurn({ ...nativeUser('next'), status: 'processing' });
        if (order !== 'reply-first') await reply('next', true);
      };
      if (order === 'reply-first') {
        await advance();
      } else {
        const settlement = backend.turnSettlement;
        if (!settlement) throw new Error('Missing turn settlement');
        const read = settlement.readOutput.bind(settlement);
        let advanced = false;
        vi.spyOn(settlement, 'readOutput').mockImplementation(async (id) => {
          if (id === current && !advanced) {
            advanced = true;
            await advance();
          }
          return read(id);
        });
      }
      vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(new Error('Offline'));
      h.coordinator.start();
      await h.coordinator.idle();
      expect(operation()).toMatchObject({ state: 'active', items: [{ status: 'active' }] });
      expect(await progress()).toMatchObject({
        turn: { items: [{ items: [{ status: 'running' }] }] },
      });
      await setStatus('next', verdict);
      await h.coordinator.wake('successor verdict');
      await h.coordinator.idle();
      expect(operation()).toMatchObject({
        state: 'finished',
        items: [
          {
            status: result,
            ...(result === 'succeeded' ? { assistantTurnId: 'assistant:next' } : {}),
          },
        ],
      });
      expect(await progress()).toMatchObject({
        turn: { items: [{ items: [{ status: result }] }] },
      });
    } finally {
      await h.coordinator.stop();
      store.close();
      await requester.close();
      await close();
    }
  });

  it.each([
    ['failed', 'failed', false],
    ['delivery_unknown', 'failed', false],
    ['handled', 'succeeded', false],
    ['canceled', 'cancelled', false],
    ['delivery_unknown', 'failed', true],
    ['handled', 'succeeded', true],
  ] as const)('waits for %s before reporting %s (steered=%s)', async (verdict, result, steered) => {
    const { backend, doc, close } = await nativeFixture();
    const requester = await nativeFixture();
    const h = await makeHarness({ roost: { target: doc, requester: requester.doc }, busy: true });
    const store = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
    const operation = () => store.get(h.requesterSessionId, 'review-round-1');
    const expectProgress = async (status: string) => {
      const read = await requester.backend.readTurn(
        `operation-progress:${h.requesterSessionId}:review-round-1`
      );
      expect(read).toMatchObject({
        state: 'ready',
        turn: { items: [{ type: 'operation_progress', items: [{ status }] }] },
      });
    };
    const inputId = steered ? 'turn-steer' : 'turn-1';
    let rebuild: ReturnType<typeof blockRebuild> | undefined;
    let inspection: Promise<unknown> | undefined;
    try {
      if (steered) {
        await backend.appendHistoryTurn({ ...nativeUser('turn-1'), status: 'handled' });
        await backend.appendHistoryTurn({
          ...nativeAssistant('partial'),
          userTurnId: 'turn-1',
          finished: true,
        });
        const meta = h.metas.get(h.targetSessionId);
        if (!meta) throw new Error('Missing target');
        meta.steerOperationLedger = {
          steer: {
            operationId: 'steer',
            userTurnId: inputId,
            expectedTurnId: 'partial',
            cancellationPolicy: 'promote',
            phase: 'settled',
            delivery: 'applied',
            status: 'handled',
            updatedAt: TEST_NOW_MS,
          },
        };
      }
      await backend.appendHistoryTurn({
        ...nativeUser(inputId),
        status: steered ? 'pending' : 'processing',
      });
      h.coordinator.start();
      if (steered) {
        // Seeing the handoff before its reply must not seal the partial result.
        await h.coordinator.idle();
        expect(operation()).toMatchObject({ state: 'active', items: [{ status: 'active' }] });
        await expectProgress('running');
        await backend.applyHistoryAction({
          kind: 'user-status',
          turnId: inputId,
          status: 'processing',
        });
      }
      // The reply closed while the input verdict was still waiting for repair.
      await backend.appendHistoryTurn({
        ...nativeAssistant('final'),
        userTurnId: inputId,
        finished: true,
      });
      await h.coordinator.wake('reply');
      await h.coordinator.idle();
      expect(operation()).toMatchObject({ state: 'active', items: [{ status: 'active' }] });
      await expectProgress('running');

      if (steered || verdict === 'canceled') {
        rebuild = blockRebuild();
        inspection = (steered ? backend : requester.backend).readHistoryQuery();
        await Promise.race([
          rebuild.entered,
          inspection.then(() => {
            throw new Error('Expected a blocked rebuild');
          }),
        ]);
      } else {
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Index offline')
        );
      }
      await backend.applyHistoryAction({ kind: 'user-status', turnId: inputId, status: verdict });
      await h.coordinator.wake('repaired');
      await h.coordinator.idle();
      expect(operation()).toMatchObject({
        state: 'finished',
        items: [
          {
            status: result,
            ...(verdict === 'delivery_unknown'
              ? { error: { code: 'STEER_DELIVERY_UNKNOWN' } }
              : {}),
            ...(verdict === 'handled' ? { assistantTurnId: 'final' } : {}),
          },
        ],
      });
      await expectProgress(result);
    } finally {
      rebuild?.resume();
      await Promise.allSettled([inspection]);
      await h.coordinator.stop();
      store.close();
      await requester.close();
      await close();
    }
  });
});

describe('LodyOperationCoordinator', () => {
  it.each(['open', 'activate'])(
    'degrades after %s failure and recovers without restarting',
    async (boundary) => {
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
      let failed = true;
      const warnings: (string | undefined)[] = [];
      const fault = () => {
        if (failed) throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
      };
      const h = await makeHarness({
        targetInputDurable: false,
        ...(boundary === 'open' ? { beforeStoreOpen: fault } : { beforeActivate: fault }),
        onAvailabilityChange: (message) => warnings.push(message),
      });
      try {
        expect(() => h.coordinator.start()).not.toThrow();
        expect(warnings.at(-1)).toContain('SQLITE_FULL');
        expect(() => h.coordinator.assertInboxAvailable()).toThrow('INBOX_UNAVAILABLE');
        await expect(h.coordinator.wake('dependent-call')).rejects.toThrow('INBOX_UNAVAILABLE');
        await h.coordinator.idle();
        expect(h.coordinator.hasPendingWorkForRequester(h.requesterSessionId)).toBe(false);
        // Degraded Inbox runs no turn work, so scheduled messages are not held as busy.
        expect(h.coordinator.hasTurnWorkForRequester(h.requesterSessionId)).toBe(false);
        expect(h.histories.get(h.targetSessionId)).toEqual([]);
        expect(h.storeLifecycle.closed).toBe(h.storeLifecycle.opened);
        expect(h.getAttachedInbox()).toBeUndefined();
        for (const store of h.openedStores)
          expect(() => store.get(h.requesterSessionId, 'review-round-1')).toThrow();
        await vi.advanceTimersByTimeAsync(30_000);
        failed = false;
        await vi.advanceTimersByTimeAsync(59_999);
        expect(() => h.coordinator.assertInboxAvailable()).toThrow('INBOX_UNAVAILABLE');
        await vi.advanceTimersByTimeAsync(1);
        await h.coordinator.idle();
        expect(() => h.coordinator.assertInboxAvailable()).not.toThrow();
        expect(warnings.at(-1)).toBeUndefined();
        expect(h.getAttachedInbox()).toBeDefined();
        expect(h.histories.get(h.targetSessionId)?.[0]?.id).toBe('turn-1');
      } finally {
        await h.coordinator.stop();
      }
      expect(h.storeLifecycle.closed).toBe(h.storeLifecycle.opened);
    }
  );

  it.each(['throw', 'error'])(
    'keeps Inbox live across a watch %s and failed retry',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const fault = Object.assign(new Error('watch failed'), { code: 'EMFILE' });
      let failing = mode === 'throw';
      const h = await makeHarness({
        busy: true,
        beforeWatch: () => {
          if (failing) throw fault;
        },
      });
      const writer = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      try {
        h.coordinator.start();
        if (mode === 'error') {
          failing = true;
          h.watcherAt(0).emit('error', fault);
        }
        expect(h.isBusy()).toBe(true);
        h.coordinator.assertInboxAvailable();
        const inbox = h.getAttachedInbox();
        expect(inbox).toBeDefined();
        await h.coordinator.idle();
        await vi.advanceTimersByTimeAsync(30_100);
        await h.coordinator.idle();
        expect(h.watchers.every((w) => w.closed)).toBe(true);
        h.setBusy(false);
        writer.finish(h.requesterSessionId, 'review-round-1', {
          type: 'result',
          value: { items: [] },
        });
        expect(queuedResults(writer, h.coordinatorOptions.workspaceId)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(5_000);
        await h.coordinator.idle();
        expect(queuedResults(writer, h.coordinatorOptions.workspaceId)).toEqual([]);
        expect(
          h.histories.get(h.requesterSessionId)?.filter((t) => t.role === 'assistant')
        ).toHaveLength(1);
        expect(h.getAttachedInbox()).toBe(inbox);
        expect(h.storeLifecycle).toEqual({ opened: 1, closed: 0 });
        await h.coordinator.stop();
        failing = false;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(h.watchers.every((w) => w.closed)).toBe(true);
        expect(h.storeLifecycle).toEqual({ opened: 1, closed: 1 });
      } finally {
        writer.close();
        await h.coordinator.stop();
      }
    }
  );

  it('catches writes across watch replacement and ignores retired watches after restart', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const h = await makeHarness();
    const writer = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
    try {
      h.coordinator.start();
      await h.coordinator.idle();
      const first = h.watcherAt(0);
      first.emit('error', new Error('EMFILE'));
      await vi.advanceTimersByTimeAsync(29_999);
      await h.coordinator.idle();
      writer.finish(h.requesterSessionId, 'review-round-1', {
        type: 'result',
        value: { items: [] },
      });
      await vi.advanceTimersByTimeAsync(20);
      await h.coordinator.idle();
      expect(queuedResults(writer, h.coordinatorOptions.workspaceId)).toEqual([]);
      const second = h.watcherAt(1);
      first.emit('error', new Error('late'));
      expect(first.closed).toBe(true);
      expect(second.closed).toBe(false);
      await h.coordinator.stop();
      expect(second.closed).toBe(true);
      h.coordinator.start();
      await h.coordinator.idle();
      second.emit('error', new Error('late'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.watchers.map((w) => w.closed)).toEqual([true, true, false]);
    } finally {
      writer.close();
      await h.coordinator.stop();
    }
  });

  it('handles operation store watcher EMFILE errors without crashing and stays functional', async () => {
    const completed = Promise.withResolvers<void>();
    const h = await makeHarness({ afterTurnComplete: completed.resolve });
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    h.coordinatorOptions.operationStoreWatchFactory = () => watcher;
    const emfile = Object.assign(new Error('EMFILE: too many open files, watch'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'watch',
    });
    try {
      h.coordinator.start();
      await h.coordinator.idle();

      expect(() => watcher.emit('error', emfile)).not.toThrow();
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('EMFILE'));

      const warnCountAfterFirstError = h.logger.warn.mock.calls.length;
      expect(() => watcher.emit('error', emfile)).not.toThrow();
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(h.logger.warn).toHaveBeenCalledTimes(warnCountAfterFirstError);

      expect(() => h.coordinator.assertInboxAvailable()).not.toThrow();
      h.histories.set(h.targetSessionId, [
        ...(h.histories.get(h.targetSessionId) ?? []),
        {
          id: 'assistant:turn-1',
          role: 'assistant',
          userTurnId: 'turn-1',
          timestamp: '2026-07-20T00:00:01.000Z',
          items: [{ type: 'text', text: 'done' }],
          fileDiff: [],
          finished: true,
        },
      ]);
      h.notifyTargetHistory();
      await completed.promise;
      await h.coordinator.idle();

      expect(h.continueSession).toHaveBeenCalledTimes(1);
      const inspectStore = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      try {
        expect(inspectStore.get(h.requesterSessionId, 'review-round-1').state).toBe('finished');
      } finally {
        inspectStore.close();
      }
    } finally {
      await h.coordinator.stop();
    }
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(() => watcher.emit('error', emfile)).not.toThrow();
  });

  it('re-establishes store watch with capped backoff and reconciles operations written during the gap', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const h = await makeHarness();
    const watchers: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
    const onChanges: Array<(filename: string | Buffer | null) => void> = [];
    const materialized: string[] = [];
    const gapTargetId = 'target-gap' as SessionId;
    h.coordinatorOptions.operationStoreWatchFactory = (_directory, onChange) => {
      const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
      watchers.push(watcher);
      onChanges.push(onChange);
      return watcher;
    };
    h.coordinatorOptions.materializeTarget = async (operation, item) => {
      materialized.push(operation.operationId);
      h.metas.set(item.target.sessionId, {
        id: item.target.sessionId,
        workspaceId: h.coordinatorOptions.workspaceId,
        machineId: h.coordinatorOptions.machineId,
        userId: 'user-1',
        cliType: 'builtin',
        agentType: 'codex',
        latestUserMsgId: item.target.userTurnId,
      } as SessionMeta);
      h.histories.set(item.target.sessionId, [
        {
          id: item.target.userTurnId,
          role: 'user',
          timestamp: '2026-07-20T00:00:00.000Z',
          items: [{ type: 'text', text: 'work' }],
          fileDiff: [],
          status: 'pending',
        },
      ]);
    };
    const emfile = Object.assign(new Error('EMFILE: too many open files, watch'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'watch',
    });
    try {
      h.coordinator.start();
      await h.coordinator.idle();
      expect(watchers).toHaveLength(1);

      watchers[0]?.emit('error', emfile);
      expect(watchers[0]?.close).toHaveBeenCalledTimes(1);

      // Write between the last fallback poll and resubscription. Only the replacement scan
      // can pick up this operation, without a metadata or history notification.
      await vi.advanceTimersByTimeAsync(29_999);
      await h.coordinator.idle();
      expect(watchers).toHaveLength(1);
      const writerStore = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      writerStore.accept({
        workspaceId: h.coordinatorOptions.workspaceId,
        ownerMachineId: h.coordinatorOptions.machineId,
        requesterSessionId: h.requesterSessionId,
        requesterUserId: 'user-1',
        operationId: 'gap-op-1',
        kind: 'session_create',
        canonicalCommand: { prompt: 'work' },
        frozenContinuationConfig: {
          inputConfig: { cliType: 'builtin', agentType: 'codex', chainDepth: 0 },
        },
        initiatorChainDepth: 0,
        createdAt: '2026-07-20T00:00:00.000Z',
        deadlineAt: '2026-07-21T00:00:00.000Z',
        items: [
          {
            status: 'active',
            target: { sessionId: gapTargetId, userTurnId: 'gap-turn-1' },
            inputDurable: false,
          },
        ],
      });
      writerStore.close();

      expect(materialized).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await h.coordinator.idle();
      expect(watchers).toHaveLength(2);
      expect(materialized).toEqual(['gap-op-1']);
      expect(h.histories.get(gapTargetId)?.[0]?.id).toBe('gap-turn-1');

      const inspectStore = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      try {
        const stored = inspectStore.get(h.requesterSessionId, 'gap-op-1');
        expect(stored.items[0]).toMatchObject({ status: 'active', inputDurable: true });
      } finally {
        inspectStore.close();
      }

      // Creating a watcher alone does not reset backoff; an immediate EMFILE doubles to 60s.
      watchers[1]?.emit('error', emfile);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(watchers).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      await h.coordinator.idle();
      expect(watchers).toHaveLength(3);

      // A real change event resets backoff back to 30s.
      onChanges[2]?.(path.basename(h.storePath));
      watchers[2]?.emit('error', emfile);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(watchers).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      await h.coordinator.idle();
      expect(watchers).toHaveLength(4);
    } finally {
      await h.coordinator.stop();
    }
  });

  it('keeps Inbox available when store watch retries throw, bounds retry backoff, and recovers on a later attempt', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const warnings: (string | undefined)[] = [];
    const h = await makeHarness({ onAvailabilityChange: (message) => warnings.push(message) });
    const watcher1 = Object.assign(new EventEmitter(), { close: vi.fn() });
    const watcher2 = Object.assign(new EventEmitter(), { close: vi.fn() });
    let watcher2OnChange: ((filename: string | Buffer | null) => void) | undefined;
    let attempts = 0;
    const materialized: string[] = [];
    const emfile = Object.assign(new Error('EMFILE: too many open files, watch'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'watch',
    });
    const acceptPendingCreate = (
      operationId: string,
      targetSessionId: SessionId,
      turnId: string
    ) => {
      const writerStore = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
      writerStore.accept({
        workspaceId: h.coordinatorOptions.workspaceId,
        ownerMachineId: h.coordinatorOptions.machineId,
        requesterSessionId: h.requesterSessionId,
        requesterUserId: 'user-1',
        operationId,
        kind: 'session_create',
        canonicalCommand: { prompt: 'work' },
        frozenContinuationConfig: {
          inputConfig: { cliType: 'builtin', agentType: 'codex', chainDepth: 0 },
        },
        initiatorChainDepth: 0,
        createdAt: '2026-07-20T00:00:00.000Z',
        deadlineAt: '2026-07-21T00:00:00.000Z',
        items: [
          {
            status: 'active',
            target: { sessionId: targetSessionId, userTurnId: turnId },
            inputDurable: false,
          },
        ],
      });
      writerStore.close();
    };
    h.coordinatorOptions.operationStoreWatchFactory = (_directory, onChange) => {
      attempts += 1;
      if (attempts === 1) return watcher1;
      if (attempts <= 8) throw emfile;
      watcher2OnChange = onChange;
      return watcher2;
    };
    h.coordinatorOptions.materializeTarget = async (operation, item) => {
      materialized.push(operation.operationId);
      h.metas.set(item.target.sessionId, {
        id: item.target.sessionId,
        workspaceId: h.coordinatorOptions.workspaceId,
        machineId: h.coordinatorOptions.machineId,
        userId: 'user-1',
        cliType: 'builtin',
        agentType: 'codex',
        latestUserMsgId: item.target.userTurnId,
      } as SessionMeta);
      h.histories.set(item.target.sessionId, [
        {
          id: item.target.userTurnId,
          role: 'user',
          timestamp: '2026-07-20T00:00:00.000Z',
          items: [{ type: 'text', text: 'work' }],
          fileDiff: [],
          status: 'pending',
        },
      ]);
    };
    try {
      h.coordinator.start();
      await h.coordinator.idle();
      warnings.length = 0;

      watcher1.emit('error', emfile);
      acceptPendingCreate('retry-throw-op', 'target-retry-throw' as SessionId, 'retry-turn-1');

      for (const [index, delay] of [
        30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
      ].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(attempts).toBe(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        await h.coordinator.idle();
        expect(attempts).toBe(index + 2);
        expect(() => h.coordinator.assertInboxAvailable()).not.toThrow();
        expect(warnings).toEqual([]);
        expect(h.getAttachedInbox()).toBeDefined();
        if (index === 0) {
          expect(materialized).toEqual(['retry-throw-op']);
        }
      }

      await vi.advanceTimersByTimeAsync(600_000);
      await h.coordinator.idle();
      expect(attempts).toBe(9);
      expect(() => h.coordinator.assertInboxAvailable()).not.toThrow();
      expect(warnings).toEqual([]);
      expect(h.getAttachedInbox()).toBeDefined();

      acceptPendingCreate('post-recovery-op', 'target-post-recovery' as SessionId, 'post-turn-1');
      watcher2OnChange?.(path.basename(h.storePath));
      // Flush ready.then(...) -> runtime.runPromise(activity.arm('store', 10, ...)) before advancing fake time.
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      await h.coordinator.idle();
      expect(materialized).toEqual(['retry-throw-op', 'post-recovery-op']);
    } finally {
      await h.coordinator.stop();
    }
  });

  it('cancels pending store watch retry on stop and ignores old epoch callbacks after restart', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const h = await makeHarness();
    const watchers: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
    const onChanges: Array<(filename: string | Buffer | null) => void> = [];
    h.coordinatorOptions.operationStoreWatchFactory = (_directory, onChange) => {
      const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
      watchers.push(watcher);
      onChanges.push(onChange);
      return watcher;
    };
    const emfile = Object.assign(new Error('EMFILE: too many open files, watch'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'watch',
    });
    try {
      h.coordinator.start();
      await h.coordinator.idle();
      expect(watchers).toHaveLength(1);

      watchers[0]?.emit('error', emfile);
      await h.coordinator.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(watchers).toHaveLength(1);

      h.coordinator.start();
      await h.coordinator.idle();
      expect(watchers).toHaveLength(2);

      // Stale callbacks from the previous epoch must not close the active watcher or arm retries.
      expect(() => watchers[0]?.emit('error', emfile)).not.toThrow();
      onChanges[0]?.(path.basename(h.storePath));
      expect(watchers[1]?.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(watchers).toHaveLength(2);
    } finally {
      await h.coordinator.stop();
    }
  });

  it('bounds startup backoff and cancels it on stop', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    let failing = true;
    let attempts = 0;
    const h = await makeHarness({
      beforeStoreOpen: () => {
        attempts++;
        if (failing) throw new Error('storage unavailable');
      },
    });
    h.coordinator.start();
    for (const [index, delay] of [
      30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
    ].entries()) {
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(delay);
      expect(attempts).toBe(index + 2);
      expect(() => h.coordinator.assertInboxAvailable()).toThrow('INBOX_UNAVAILABLE');
    }
    await h.coordinator.recoverStop();
    expect(vi.getTimerCount()).toBe(0);
    failing = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.storeLifecycle).toEqual({ opened: 0, closed: 0 });
    expect(attempts).toBe(8);
    try {
      h.coordinator.start();
      await h.coordinator.idle();
      expect(() => h.coordinator.assertInboxAvailable()).not.toThrow();
    } finally {
      await h.coordinator.stop();
    }
    expect(h.storeLifecycle).toEqual({ opened: 1, closed: 1 });
  });

  it('keeps a newer database byte-for-byte unchanged while degraded', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const h = await makeHarness();
    const db = new Database(h.storePath);
    db.prepare("UPDATE orchestration_meta SET value='99' WHERE key='schema_version'").run();
    db.close();
    const before = await readFile(h.storePath);
    try {
      h.coordinator.start();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(() => h.coordinator.assertInboxAvailable()).toThrow('INBOX_UNAVAILABLE');
      expect(vi.getTimerCount()).toBe(0);
      expect(await readFile(h.storePath)).toEqual(before);
    } finally {
      await h.coordinator.recoverStop();
    }
  });

  it.each(['INBOX_SCHEMA_UNSUPPORTED', 'INBOX_PROTOCOL_REQUIRED'])(
    'does not retry or write after %s',
    async (reason) => {
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
      const h = await makeHarness({
        beforeActivate: () => {
          throw new Error(reason);
        },
      });
      const readModes = () => {
        const db = new Database(h.storePath, { readonly: true });
        try {
          return db.prepare('SELECT * FROM inbox_modes').all();
        } finally {
          db.close();
        }
      };
      const before = readModes();
      try {
        expect(() => h.coordinator.start()).not.toThrow();
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(vi.getTimerCount()).toBe(0);
        expect(h.storeLifecycle).toEqual({ opened: 1, closed: 1 });
        expect(() => h.coordinator.assertInboxAvailable()).toThrow('INBOX_UNAVAILABLE');
        expect(readModes()).toEqual(before);
      } finally {
        await h.coordinator.stop();
      }
    }
  );

  it.each([
    undefined,
    {
      v: 1 as const,
      kind: 'agent' as const,
      sessionId: 'requester-1',
      turnId: 'origin-turn',
      name: 'Delegating agent',
    },
  ])('keeps synthetic Inbox continuations silent with frozen author %j', async (author) => {
    const completed = Promise.withResolvers<void>();
    const harness = await makeHarness({ author, afterTurnComplete: completed.resolve });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      store.finish(harness.requesterSessionId, 'review-round-1', {
        type: 'result',
        value: { items: [] },
      });
      harness.coordinator.start();
      await completed.promise;
      await harness.coordinator.stop();

      const [message, dispatch] = harness.continueSession.mock.calls[0] ?? [];
      expect(dispatch?.notificationAudience).toEqual({ kind: 'unknown' });
      const input = message as { userTurnId: string };
      expect(
        projectTurnAttention({
          scope: { workspaceId: harness.coordinatorOptions.workspaceId, recipientId: 'user-1' },
          sessionId: harness.requesterSessionId,
          turnId: input.userTurnId,
          audience: dispatch?.notificationAudience ?? { kind: 'user' },
          outcome: { kind: 'succeeded' },
        })
      ).toBeNull();
      expect(queuedResults(store, harness.coordinatorOptions.workspaceId)).toEqual([]);
      expect(harness.histories.get(harness.requesterSessionId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            userTurnId: input.userTurnId,
            finished: true,
          }),
        ])
      );
      expect(store.get(harness.requesterSessionId, 'review-round-1').author).toEqual(author);
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('continues delegated results from an Automation-started Turn as ordinary system input', async () => {
    const completed = Promise.withResolvers<void>();
    const harness = await makeHarness({
      afterTurnComplete: completed.resolve,
      continuationInputConfig: {
        cliType: 'builtin',
        agentType: 'codex',
        chainDepth: 0,
        _lodyAutomation: {
          invocationId: 'invocation-1',
          ruleId: 'rule-1',
          ruleRevision: 1,
          eventRef: 'event-1',
          authorizationUserId: 'user-1',
          nativeSessionId: 'native-1',
        },
      },
    });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      store.finish(harness.requesterSessionId, 'review-round-1', {
        type: 'result',
        value: { items: [] },
      });
      harness.coordinator.start();
      await completed.promise;
      await harness.coordinator.stop();

      const [message] = harness.continueSession.mock.calls[0] ?? [];
      const { acpSessionConfig } = message as { acpSessionConfig: Record<string, unknown> };
      expect(acpSessionConfig).not.toHaveProperty('_lodyAutomation');
      expect(acpSessionConfig).toMatchObject({
        cliType: 'builtin',
        agentType: 'codex',
        chainDepth: 0,
      });
      expect(queuedResults(store, harness.coordinatorOptions.workspaceId)).toEqual([]);
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('tells the requester once when the chain cap holds results back from the agent', async () => {
    const harness = await makeHarness({
      continuationInputConfig: {
        cliType: 'builtin',
        agentType: 'codex',
        chainDepth: LODY_MAX_CHAIN_DEPTH + 1,
      },
    });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    const notices = () =>
      (harness.histories.get(harness.requesterSessionId) ?? []).filter((entry) =>
        entry.items?.some((item) => item.type === 'system_notice' && item.name === 'agent_warning')
      );
    try {
      store.finish(harness.requesterSessionId, 'review-round-1', {
        type: 'result',
        value: { items: [] },
      });
      harness.coordinator.start();
      await harness.coordinator.idle();
      await vi.waitFor(() => {
        expect(notices()).toHaveLength(1);
      });
      harness.triggerOperationStoreWake();
      await harness.coordinator.idle();

      expect(harness.continueSession).not.toHaveBeenCalled();
      const [notice] = notices();
      expect(notices()).toHaveLength(1);
      expect(notice).toMatchObject({
        role: 'system',
        items: [
          {
            type: 'system_notice',
            name: 'agent_warning',
            meta: { source: 'delegationChainResultsHeld' },
          },
        ],
      });
      const message = (notice?.items?.[0] as { meta?: { message?: string } }).meta?.message;
      expect(message).toContain(`${LODY_MAX_CHAIN_DEPTH} hops`);
      expect(message).toContain('1 delegated result');
      expect(queuedResults(store, harness.coordinatorOptions.workspaceId)).toHaveLength(1);
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('retires a depth-limited intent without writing a zero-result notice after results are already acknowledged', async () => {
    const harness = await makeHarness({
      continuationInputConfig: {
        cliType: 'builtin',
        agentType: 'codex',
        chainDepth: LODY_MAX_CHAIN_DEPTH + 1,
      },
    });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    const notices = () =>
      (harness.histories.get(harness.requesterSessionId) ?? []).filter((entry) =>
        entry.items?.some((item) => item.type === 'system_notice' && item.name === 'agent_warning')
      );
    try {
      store.inbox.activate(harness.coordinatorOptions.workspaceId, 'pre-start-owner');
      store.finish(harness.requesterSessionId, 'review-round-1', {
        type: 'result',
        value: { items: [] },
      });
      const [intent] = store.inbox.pending(harness.coordinatorOptions.workspaceId);
      expect(store.inbox.prepare(intent.input, 'pre-start-owner', intent.intentId)).toBeUndefined();
      expect(
        store.inbox.acknowledgeOperation(
          {
            workspaceId: harness.coordinatorOptions.workspaceId,
            sessionId: harness.requesterSessionId,
            userId: harness.coordinatorOptions.userId,
          },
          'review-round-1'
        )
      ).toBe(true);
      expect(store.inbox.depthLimitedIntents(harness.coordinatorOptions.workspaceId)).toEqual([
        { intentId: intent.intentId, sessionId: harness.requesterSessionId, pendingResults: 0 },
      ]);

      harness.coordinator.start();
      await harness.coordinator.idle();

      expect(notices()).toEqual([]);
      expect(store.inbox.depthLimitedIntents(harness.coordinatorOptions.workspaceId)).toEqual([]);
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('isolates slow remote catch-up so unrelated local Operations still finalize and stop cleanly', async () => {
    let releaseSlowCatchUp: (() => void) | undefined;
    let slowCatchUpStarted: (() => void) | undefined;
    const slowCatchUpEntered = new Promise<void>((resolve) => {
      slowCatchUpStarted = resolve;
    });
    const slowCatchUpGate = new Promise<void>((resolve) => {
      releaseSlowCatchUp = resolve;
    });
    const harness = await makeHarness({
      targetInputDurable: false,
      confirmTargetReadable: async (docId) => {
        if (docId === getSessionRoomId(harness.targetSessionId)) {
          slowCatchUpStarted?.();
          await slowCatchUpGate;
        }
      },
    });
    const localTargetId = 'local-fast-target' as SessionId;
    harness.metas.set(localTargetId, {
      id: localTargetId,
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
      latestUserMsgId: 'local-turn-1',
    });
    harness.histories.set(localTargetId, [
      {
        id: 'local-turn-1',
        role: 'user',
        timestamp: '2026-07-20T00:00:00.000Z',
        items: [{ type: 'text', text: 'local work' }],
        fileDiff: [],
        status: 'handled',
      },
      {
        id: 'assistant:local-turn-1',
        role: 'assistant',
        userTurnId: 'local-turn-1',
        timestamp: '2026-07-20T00:00:00.500Z',
        items: [{ type: 'text', text: 'fast local result' }],
        fileDiff: [],
        finished: true,
      },
    ]);
    const seedStore = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    seedStore.accept({
      workspaceId: 'workspace-1' as WorkspaceId,
      ownerMachineId: 'machine-1' as MachineId,
      requesterSessionId: harness.requesterSessionId,
      requesterUserId: 'user-1',
      operationId: 'local-fast-op',
      kind: 'session_chat',
      canonicalCommand: { sessionId: localTargetId, prompt: 'local work' },
      frozenContinuationConfig: {
        inputConfig: { cliType: 'builtin', agentType: 'codex', chainDepth: 0 },
      },
      initiatorChainDepth: 0,
      createdAt: '2026-07-19T00:00:00.000Z',
      deadlineAt: '2026-07-21T00:00:00.000Z',
      items: [
        {
          status: 'active',
          target: { sessionId: localTargetId, userTurnId: 'local-turn-1' },
          inputDurable: true,
        },
      ],
    });
    seedStore.close();

    harness.coordinator.start();
    try {
      await slowCatchUpEntered;
      await harness.coordinator.wake('check-local-op');
      const inspectStore = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        expect(inspectStore.get(harness.requesterSessionId, 'local-fast-op')).toMatchObject({
          state: 'finished',
          completion: {
            type: 'result',
            value: { items: [{ status: 'succeeded', output: { text: 'fast local result' } }] },
          },
        });
        expect(inspectStore.get(harness.requesterSessionId, 'review-round-1').state).toBe('active');
      } finally {
        inspectStore.close();
      }
    } finally {
      releaseSlowCatchUp?.();
      await harness.coordinator.stop();
    }
  });

  it('bounds hanging catch-up via Effect Clock timeout and retries on bounded backoff', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    let attempts = 0;
    let releaseHungAttempt: (() => void) | undefined;
    const harness = await makeHarness({
      targetInputDurable: false,
      confirmTargetReadable: async () => {
        attempts += 1;
        if (attempts === 1) {
          await new Promise<void>((resolve) => {
            releaseHungAttempt = resolve;
          });
        }
      },
    });
    harness.coordinator.start();
    try {
      await harness.coordinator.wake('startup-kick');
      expect(attempts).toBe(1);
      expect(harness.materializeTarget).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(8_000);
      await harness.coordinator.idle();
      expect(harness.materializeTarget).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      await harness.coordinator.idle();
      expect(attempts).toBe(2);
      expect(harness.materializeTarget).toHaveBeenCalledTimes(1);
      const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
          status: 'active',
          inputDurable: true,
        });
      } finally {
        store.close();
      }
    } finally {
      releaseHungAttempt?.();
      await harness.coordinator.stop();
    }
  });

  it('passes resolved target machine to confirmTargetReadable for cold same-machine creation and does not abort post-pointer flush', async () => {
    const seenMachineIds: Array<MachineId | undefined> = [];
    let releasePostPointerFlush: (() => void) | undefined;
    let pointerWritten!: () => void;
    const pointerWrittenReady = new Promise<void>((resolve) => {
      pointerWritten = resolve;
    });
    let abortedDuringFlush = false;
    const harness = await makeHarness({
      targetInputDurable: false,
      operationKind: 'session_create',
      confirmTargetReadable: async (_docId, _reason, targetMachineId) => {
        seenMachineIds.push(targetMachineId);
      },
    });
    harness.metas.delete(harness.targetSessionId);
    harness.materializeTarget.mockImplementation(async (_op, item, _index, signal) => {
      signal.addEventListener('abort', () => {
        abortedDuringFlush = true;
      });
      harness.metas.set(item.target.sessionId, {
        id: item.target.sessionId,
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        userId: 'user-1',
        cliType: 'builtin',
        agentType: 'codex',
        latestUserMsgId: item.target.userTurnId,
      });
      harness.histories.set(item.target.sessionId, [
        {
          id: item.target.userTurnId,
          role: 'user',
          timestamp: '2026-07-20T00:00:00.000Z',
          items: [{ type: 'text', text: 'created work' }],
          fileDiff: [],
          status: 'pending',
        },
      ]);
      pointerWritten();
      await new Promise<void>((resolve) => {
        releasePostPointerFlush = resolve;
      });
    });
    harness.coordinator.start();
    try {
      await pointerWrittenReady;
      await harness.coordinator.wake('doc-metadata-after-pointer');
      expect(abortedDuringFlush).toBe(false);
      releasePostPointerFlush?.();
      await harness.coordinator.idle();
      expect(seenMachineIds).toEqual(['machine-1']);
      expect(abortedDuringFlush).toBe(false);
    } finally {
      releasePostPointerFlush?.();
      await harness.coordinator.stop();
    }
  });

  it('recovers local creation using daemon authority even when remote Streams is unavailable', async () => {
    const harness = await makeHarness({
      targetInputDurable: false,
      operationKind: 'session_create',
      targetDocSync: async () => {
        throw new Error('No remote Streams in OSS');
      },
      confirmTargetReadable: async () => {},
    });
    harness.coordinator.start();
    try {
      await harness.coordinator.idle();
      expect(
        harness.histories.get(harness.targetSessionId)?.filter((turn) => turn.id === 'turn-1')
      ).toHaveLength(1);
      await harness.coordinator.wake('retry');
      expect(
        harness.histories.get(harness.targetSessionId)?.filter((turn) => turn.id === 'turn-1')
      ).toHaveLength(1);
      expect(harness.syncRemoteDocOrThrow).not.toHaveBeenCalled();
      const history = harness.histories.get(harness.targetSessionId);
      if (!history?.[0]) throw new Error('Missing materialized target');
      history[0] = { ...history[0], status: 'handled' };
      history.push({
        id: 'assistant:turn-1',
        role: 'assistant',
        userTurnId: 'turn-1',
        timestamp: '2026-07-20T00:00:00.500Z',
        items: [{ type: 'text', text: 'local result' }],
        fileDiff: [],
        finished: true,
      });
      await harness.coordinator.wake('local-target-finished');
      await harness.coordinator.wake('duplicate-finish');
      const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
          state: 'finished',
          completion: {
            type: 'result',
            value: { items: [{ status: 'succeeded', output: { text: 'local result' } }] },
          },
        });
        expect(queuedResults(store, 'workspace-1' as WorkspaceId)).toHaveLength(1);
        expect(
          harness.histories
            .get(harness.requesterSessionId)
            ?.filter((turn) => turn.role === 'assistant')
        ).toHaveLength(0);
      } finally {
        store.close();
      }
    } finally {
      await harness.coordinator.stop();
    }
  });

  it('retries transient target materialization on its own bounded timer', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const harness = await makeHarness({
      targetInputDurable: false,
      materializationFailuresBeforeSuccess: 2,
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    harness.triggerOperationStoreWake();
    await vi.advanceTimersByTimeAsync(10);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(489);
    await harness.coordinator.wake('session-meta');
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_999);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(3);

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'active',
        inputDurable: true,
        target: { sessionId: harness.targetSessionId, userTurnId: 'turn-1' },
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('recognizes an ambiguous successful write before retrying materialization', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const harness = await makeHarness({
      targetInputDurable: false,
      materializationFailuresBeforeSuccess: 1,
      materializationWritesBeforeFailure: true,
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'active',
        inputDurable: true,
        target: { sessionId: harness.targetSessionId, userTurnId: 'turn-1' },
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('waits for cross-replica target catch-up before replaying a fixed turn', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const fixedTurn: SessionHistoryInput = {
      id: 'turn-1',
      role: 'user',
      timestamp: '2026-07-20T00:00:00.000Z',
      items: [{ type: 'text', text: 'work' }],
      fileDiff: [],
      status: 'pending',
    };
    const acceptorReplica = new LoroDoc();
    acceptorReplica.getList('history').insert(0, fixedTurn);
    acceptorReplica.commit();
    const daemonReplica = new LoroDoc();
    let syncAttempt = 0;
    const readDaemonHistory = (): SessionHistoryInput[] => {
      const fixedCount = daemonReplica
        .getList('history')
        .toJSON()
        .filter(
          (entry: unknown) =>
            typeof entry === 'object' &&
            entry !== null &&
            'id' in entry &&
            entry.id === fixedTurn.id
        ).length;
      return fixedCount > 0 ? [fixedTurn] : [];
    };
    const harness = await makeHarness({
      targetInputDurable: false,
      targetDocSync: async () => {
        syncAttempt += 1;
        if (syncAttempt === 1) {
          throw new Error('target bootstrap unavailable');
        }
        daemonReplica.import(acceptorReplica.export({ mode: 'update' }));
        return {
          history: readDaemonHistory(),
          meta: {
            id: 'target-1' as SessionId,
            workspaceId: 'workspace-1' as WorkspaceId,
            machineId: 'machine-1' as MachineId,
            userId: 'user-1',
            cliType: 'builtin',
            agentType: 'codex',
            latestUserMsgId: fixedTurn.id,
          },
        };
      },
      materializeTargetOverride: async () => {
        daemonReplica.getList('history').insert(0, fixedTurn);
        daemonReplica.commit();
      },
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    expect(harness.syncRemoteDocOrThrow).toHaveBeenCalledTimes(1);
    expect(harness.materializeTarget).not.toHaveBeenCalled();
    let store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
      status: 'active',
      inputDurable: false,
    });
    store.close();

    await vi.advanceTimersByTimeAsync(1_000);
    await harness.coordinator.idle();

    expect(harness.syncRemoteDocOrThrow).toHaveBeenCalledTimes(2);
    expect(harness.materializeTarget).not.toHaveBeenCalled();
    expect(
      daemonReplica
        .getList('history')
        .toJSON()
        .filter(
          (entry: unknown) =>
            typeof entry === 'object' &&
            entry !== null &&
            'id' in entry &&
            entry.id === fixedTurn.id
        )
    ).toHaveLength(1);
    store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'active',
        inputDurable: true,
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('replays when the fixed turn exists but its dispatch pointer was not written', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const harness = await makeHarness({
      targetInputDurable: false,
      materializationFailuresBeforeSuccess: 1,
      materializationWritesDocBeforeFailure: true,
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await harness.coordinator.idle();
    expect(harness.materializeTarget).toHaveBeenCalledTimes(2);

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'active',
        inputDurable: true,
        target: { sessionId: harness.targetSessionId, userTurnId: 'turn-1' },
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('does not replay a handled fixed turn after the latest pointer advances', async () => {
    const harness = await makeHarness({
      targetInputDurable: true,
      acceptedInputDurable: false,
    });
    harness.metas.set(harness.targetSessionId, {
      ...harness.metas.get(harness.targetSessionId)!,
      latestUserMsgId: 'turn-2',
      lastHandledUserMsgId: 'turn-1',
    });

    harness.coordinator.start();
    await harness.coordinator.idle();

    expect(harness.materializeTarget).not.toHaveBeenCalled();
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'active',
        inputDurable: true,
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('does not start materialization after the deadline passes during an evidence read', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const deadlineMs = TEST_NOW_MS + 1;
    let nowMs = TEST_NOW_MS;
    let releaseMetaReadSignal!: () => void;
    let markMetaReadStarted!: () => void;
    const metaReadStarted = new Promise<void>((resolve) => {
      markMetaReadStarted = resolve;
    });
    const releaseMetaRead = new Promise<void>((resolve) => {
      releaseMetaReadSignal = resolve;
    });
    let firstTargetMetaRead = true;
    const harness = await makeHarness({
      targetInputDurable: false,
      deadlineAt: new Date(deadlineMs).toISOString(),
      now: () => nowMs,
      beforeTargetMetaRead: async () => {
        if (!firstTargetMetaRead) return;
        firstTargetMetaRead = false;
        markMetaReadStarted();
        await releaseMetaRead;
      },
    });

    harness.coordinator.start();
    await metaReadStarted;
    nowMs = deadlineMs;
    releaseMetaReadSignal();
    await harness.coordinator.idle();

    expect(harness.materializeTarget).not.toHaveBeenCalled();
    const store = new LodyOperationStore(harness.storePath, () => nowMs);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'failed',
        error: { code: 'TARGET_TIMEOUT' },
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('does not start materialization after the deadline passes during target catch-up', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const deadlineMs = TEST_NOW_MS + 1;
    let nowMs = TEST_NOW_MS;
    let releaseTargetSync!: () => void;
    let markTargetSyncStarted!: () => void;
    const targetSyncStarted = new Promise<void>((resolve) => {
      markTargetSyncStarted = resolve;
    });
    const targetSyncRelease = new Promise<void>((resolve) => {
      releaseTargetSync = resolve;
    });
    const harness = await makeHarness({
      targetInputDurable: false,
      deadlineAt: new Date(deadlineMs).toISOString(),
      now: () => nowMs,
      targetDocSync: async () => {
        markTargetSyncStarted();
        await targetSyncRelease;
      },
    });

    harness.coordinator.start();
    await targetSyncStarted;
    nowMs = deadlineMs;
    releaseTargetSync();
    await harness.coordinator.idle();

    expect(harness.materializeTarget).not.toHaveBeenCalled();
    const store = new LodyOperationStore(harness.storePath, () => nowMs);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1').items[0]).toMatchObject({
        status: 'failed',
        error: { code: 'TARGET_TIMEOUT' },
      });
    } finally {
      store.close();
      await harness.coordinator.stop();
    }
  });

  it('turns an unterminal target into TARGET_TIMEOUT without cancelling it', async () => {
    const harness = await makeHarness({ deadlineAt: '2026-07-19T23:59:59.000Z' });
    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
        state: 'finished',
        completion: {
          type: 'result',
          value: { items: [{ status: 'failed', error: { code: 'TARGET_TIMEOUT' } }] },
        },
      });
    } finally {
      store.close();
    }
  });

  it.each([
    {
      status: 'failed' as const,
      expected: { status: 'failed', error: { code: 'TARGET_FAILED' } },
    },
    {
      status: 'canceled' as const,
      expected: { status: 'cancelled' },
    },
    {
      status: 'canceled' as const,
      cancellationReason: 'user_stop' as const,
      expected: { status: 'cancelled', cancellationReason: 'user_stop' },
    },
  ])(
    'keeps $status ahead of terminal assistant partial output',
    async ({ status, expected, ...source }) => {
      const harness = await makeHarness();
      const targetHistory = harness.histories.get(harness.targetSessionId)!;
      targetHistory[0] = { ...targetHistory[0]!, status, ...source };
      targetHistory.push({
        id: 'assistant:turn-1',
        role: 'assistant',
        userTurnId: 'turn-1',
        timestamp: '2026-07-20T00:00:00.500Z',
        items: [{ type: 'text', text: 'partial output' }],
        fileDiff: [],
        finished: true,
      });

      harness.coordinator.start();
      await harness.coordinator.idle();
      await harness.coordinator.stop();

      const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
          state: 'finished',
          completion: { type: 'result', value: { items: [expected] } },
        });
        if ('cancellationReason' in source) {
          expect(queuedResults(store, harness.coordinatorOptions.workspaceId)).toEqual([]);
          expect(
            harness.histories
              .get(harness.requesterSessionId)
              ?.some((turn) => turn.role === 'assistant')
          ).toBe(false);
        }
      } finally {
        store.close();
      }
    }
  );

  it('explains a failed target with its recorded chat failure notice', async () => {
    const harness = await makeHarness();
    const targetHistory = harness.histories.get(harness.targetSessionId)!;
    targetHistory[0] = { ...targetHistory[0]!, status: 'failed' };
    targetHistory.push({
      id: 'system-notice-1',
      role: 'system',
      timestamp: '2026-07-20T00:00:00.500Z',
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_upstream_api_error',
            message: "You've hit your usage limit. Try again at 7:20 AM.",
          },
        },
      ],
      fileDiff: [],
    } as SessionHistoryInput);

    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
        completion: {
          type: 'result',
          value: {
            items: [
              {
                status: 'failed',
                error: {
                  code: 'TARGET_FAILED',
                  message:
                    "Target Turn failed (acp_upstream_api_error): You've hit your usage limit. Try again at 7:20 AM.",
                  retryable: true,
                  reason: 'usage_limit',
                  detail: "You've hit your usage limit. Try again at 7:20 AM.",
                },
              },
            ],
          },
        },
      });
    } finally {
      store.close();
    }
  });

  it('keeps context overflow distinct from a usage limit', async () => {
    const harness = await makeHarness();
    const targetHistory = harness.histories.get(harness.targetSessionId)!;
    targetHistory[0] = { ...targetHistory[0]!, status: 'failed' };
    targetHistory.push({
      id: 'system-notice-context',
      role: 'system',
      timestamp: '2026-07-20T00:00:00.500Z',
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_internal_error',
            message: 'API Error: 400 prompt is too long: maximum context length is 200000 tokens',
          },
        },
      ],
      fileDiff: [],
    } as SessionHistoryInput);

    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();

    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
        completion: {
          type: 'result',
          value: {
            items: [
              {
                status: 'failed',
                error: {
                  code: 'TARGET_FAILED',
                  reason: 'context_overflow',
                  retryable: false,
                },
              },
            ],
          },
        },
      });
    } finally {
      store.close();
    }
  });

  describe('steer handoff', () => {
    const steerHandoff = async (
      successor: { status: SessionHistoryInput['status']; cancellationReason?: 'user_stop' },
      successorFinished: boolean | 'absent',
      deadlineAt?: string
    ) => {
      const harness = await makeHarness(deadlineAt ? { deadlineAt } : undefined);
      const targetHistory = harness.histories.get(harness.targetSessionId)!;
      targetHistory[0] = { ...targetHistory[0]!, status: 'handled' };
      targetHistory.push(
        {
          id: 'assistant:turn-1',
          role: 'assistant',
          userTurnId: 'turn-1',
          timestamp: '2026-07-20T00:00:00.500Z',
          items: [{ type: 'text', text: 'partial output' }],
          fileDiff: [],
          finished: true,
        },
        {
          id: 'turn-steer',
          role: 'user',
          timestamp: '2026-07-20T00:00:00.600Z',
          items: [{ type: 'text', text: 'also cover the edge case' }],
          fileDiff: [],
          ...successor,
        },
        ...(successorFinished === 'absent'
          ? []
          : [
              {
                id: 'assistant:turn-steer',
                role: 'assistant' as const,
                userTurnId: 'turn-steer',
                timestamp: '2026-07-20T00:00:00.700Z',
                items: [{ type: 'text' as const, text: 'final summary' }],
                fileDiff: [],
                finished: successorFinished,
              },
            ])
      );
      harness.metas.set(harness.targetSessionId, {
        ...harness.metas.get(harness.targetSessionId)!,
        steerOperationLedger: {
          'steer:turn-steer': {
            operationId: 'steer:turn-steer',
            userTurnId: 'turn-steer',
            expectedTurnId: 'assistant:turn-1',
            cancellationPolicy: 'promote',
            phase: 'settled',
            delivery: 'applied',
            status: 'handled',
            updatedAt: TEST_NOW_MS,
          },
        },
      });
      harness.coordinator.start();
      await harness.coordinator.idle();
      await harness.coordinator.stop();
      const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        return store.get(harness.requesterSessionId, 'review-round-1');
      } finally {
        store.close();
      }
    };

    it('completes a steered-away target with the successor final reply', async () => {
      expect(await steerHandoff({ status: 'handled' }, true)).toMatchObject({
        state: 'finished',
        completion: {
          type: 'result',
          value: {
            items: [
              {
                status: 'succeeded',
                assistantTurnId: 'assistant:turn-steer',
                output: { text: 'final summary' },
              },
            ],
          },
        },
      });
    });

    it('keeps waiting for an unfinished successor instead of returning sealed partial output', async () => {
      expect(
        await steerHandoff({ status: 'processing' }, false, '2026-07-19T23:59:59.000Z')
      ).toMatchObject({
        state: 'finished',
        completion: {
          type: 'result',
          value: { items: [{ status: 'failed', error: { code: 'TARGET_TIMEOUT' } }] },
        },
      });
    });

    it.each(['handled', 'failed'] as const)(
      'keeps the original result when an applied steer settles %s without a successor turn',
      async (status) => {
        // stale-turn after provider acceptance, or a failure before handoff:
        // no successor turn exists, so the original turn's reply stands.
        expect(await steerHandoff({ status }, 'absent')).toMatchObject({
          state: 'finished',
          completion: {
            type: 'result',
            value: {
              items: [
                {
                  status: 'succeeded',
                  assistantTurnId: 'assistant:turn-1',
                  output: { text: 'partial output' },
                },
              ],
            },
          },
        });
      }
    );

    it('keeps ambiguous steer delivery even when the successor reply is missing', async () => {
      expect(await steerHandoff({ status: 'delivery_unknown' }, 'absent')).toMatchObject({
        state: 'finished',
        items: [{ status: 'failed', error: { code: 'STEER_DELIVERY_UNKNOWN', retryable: false } }],
      });
    });

    it.each([true, 'absent'] as const)(
      'reports a user Stop of the successor as the delegated cancellation (reply=%s)',
      async (reply) => {
        expect(
          await steerHandoff({ status: 'canceled', cancellationReason: 'user_stop' }, reply)
        ).toMatchObject({
          state: 'finished',
          completion: {
            type: 'result',
            value: { items: [{ status: 'cancelled', cancellationReason: 'user_stop' }] },
          },
        });
      }
    );
  });

  it('uses durable local Stop before stale partial output or an expired deadline can return a receipt', async () => {
    const harness = await makeHarness({ deadlineAt: '2026-07-19T00:00:00Z' });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      const input = {
        workspaceId: harness.coordinatorOptions.workspaceId,
        sessionId: harness.targetSessionId,
        userId: 'user-1',
        inputId: 'turn-1',
        kind: 'task' as const,
        config: {},
      };
      store.inbox.activate(input.workspaceId, 'target-owner');
      store.inbox.accept(input);
      store.inbox.begin(input, 'target-execution');
      expect(store.inbox.pause(input, 'target-execution', [], 'manual-stop')).toBe(true);
      // The cancellation projection has not arrived. The requester sees only partial terminal output.
      harness.histories.get(harness.targetSessionId)?.push({
        id: 'partial',
        role: 'assistant',
        userTurnId: 'turn-1',
        timestamp: '2026-07-20T00:00:00Z',
        items: [{ type: 'text', text: 'partial' }],
        finished: true,
        fileDiff: [],
      });
      harness.coordinator.start();
      await harness.coordinator.idle();
      await harness.coordinator.stop();
      expect(store.get(harness.requesterSessionId, 'review-round-1')).toMatchObject({
        state: 'finished',
        completion: {
          type: 'result',
          value: { items: [{ status: 'cancelled', cancellationReason: 'user_stop' }] },
        },
      });
      expect(queuedResults(store, input.workspaceId)).toEqual([]);
      expect(
        harness.histories.get(harness.requesterSessionId)?.some((turn) => turn.role === 'assistant')
      ).toBe(false);
    } finally {
      await harness.coordinator.stop();
      store.close();
    }
  });

  it('holds one store connection for its lifetime instead of churning WAL sidecars', async () => {
    // Regression: per-reconcile open/close deletes and recreates the SQLite
    // WAL/SHM files, which the store directory watcher observes as fresh
    // events — a self-sustaining wake loop that starves the event loop.
    const harness = await makeHarness();

    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.wake('hint-1');
    await harness.coordinator.idle();
    await harness.coordinator.wake('hint-2');
    await harness.coordinator.idle();
    expect(harness.storeLifecycle).toEqual({ opened: 1, closed: 0 });

    await harness.coordinator.stop();
    expect(harness.storeLifecycle).toEqual({ opened: 1, closed: 1 });
  });

  it('keeps durable create targets queued until exact target execution evidence is present', async () => {
    const harness = await makeHarness({
      operationKind: 'session_create',
      targetInputDurable: true,
      acceptedInputDurable: true,
      busy: true,
      activeTurnId: 'assistant:unrelated-turn',
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();

    const progress = harness.histories
      .get(harness.requesterSessionId)
      ?.find((entry) => entry.id === 'operation-progress:requester-1:review-round-1');
    expect(progress?.items).toEqual([
      {
        type: 'operation_progress',
        operationId: 'review-round-1',
        operationKind: 'session_create',
        items: [{ target: { sessionId: 'target-1', userTurnId: 'turn-1' }, status: 'created' }],
      },
    ]);
  });

  it('marks create progress running only for the exact target turn', async () => {
    const harness = await makeHarness({
      operationKind: 'session_create',
      targetInputDurable: true,
      acceptedInputDurable: true,
      busy: true,
      activeTurnId: 'assistant:turn-1',
    });

    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();

    const progress = harness.histories
      .get(harness.requesterSessionId)
      ?.find((entry) => entry.id === 'operation-progress:requester-1:review-round-1');
    expect(progress?.items).toEqual([
      {
        type: 'operation_progress',
        operationId: 'review-round-1',
        operationKind: 'session_create',
        items: [{ target: { sessionId: 'target-1', userTurnId: 'turn-1' }, status: 'running' }],
      },
    ]);
  });

  it.each(
    (['deadline', 'cancelled', 'error'] as const).flatMap((reason) =>
      (['succeeded', 'failed', 'cancelled'] as const).map((terminal) => ({ reason, terminal }))
    )
  )(
    'reconciles target $terminal after root $reason, delivery and daemon restart without another continuation',
    async ({ reason, terminal }) => {
      const completed = Promise.withResolvers<void>();
      const harness = await makeHarness({
        afterTurnComplete: () => completed.resolve(),
        operationKind: 'session_create',
        deadlineAt: reason === 'deadline' ? '2026-07-19T23:59:59.000Z' : '2026-07-21T00:00:00.000Z',
      });
      if (reason !== 'deadline') {
        const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
        try {
          if (reason === 'cancelled') store.cancel(harness.requesterSessionId, 'review-round-1');
          else
            store.finish(harness.requesterSessionId, 'review-round-1', {
              type: 'error',
              error: {
                code: 'COORDINATOR_FAILED',
                message: 'synthetic root error',
                retryable: false,
              },
            });
        } finally {
          store.close();
        }
      }
      const targetHistory = harness.histories.get(harness.targetSessionId);
      const targetTurn = targetHistory?.[0];
      if (!targetHistory || !targetTurn) throw new Error('missing target fixture');
      targetHistory[0] = { ...targetTurn, status: 'processing' };
      const read = () => {
        const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
        try {
          return {
            pending: store.listPendingProgress(
              'workspace-1' as WorkspaceId,
              'machine-1' as MachineId
            ),
            deliveries: queuedResults(store, 'workspace-1' as WorkspaceId),
            completion: store.get(harness.requesterSessionId, 'review-round-1').completion,
          };
        } finally {
          store.close();
        }
      };
      const status = () =>
        harness.histories
          .get(harness.requesterSessionId)
          ?.flatMap((row) => row.items ?? [])
          .find((item) => item.type === 'operation_progress')?.items[0]?.status;
      harness.coordinator.start();
      await harness.coordinator.idle();
      expect(status()).toBe('running');
      expect(read().pending).toHaveLength(1);
      expect(read().deliveries).toHaveLength(1);
      const meta = harness.metas.get(harness.targetSessionId);
      if (!meta) throw new Error('missing target metadata fixture');
      harness.metas.delete(harness.targetSessionId);
      harness.notifyTargetHistory();
      await harness.coordinator.idle();
      expect(status()).toBe('running');
      expect(read().pending).toHaveLength(1);
      harness.metas.set(harness.targetSessionId, meta);
      await completed.promise;
      const rootResult = read().completion;
      const requesterBefore = harness.histories.get(harness.requesterSessionId) ?? [];
      const continuationIds = requesterBefore
        .filter((row) => row.role === 'assistant')
        .map((row) => row.id);
      expect(continuationIds).toHaveLength(1);
      await harness.coordinator.stop();
      // Opening the same SQLite store must restore observation even with no active Operation or runnable intent.
      harness.coordinator.start();
      await harness.coordinator.idle();
      expect(status()).toBe('running');
      targetHistory[0] = {
        ...targetTurn,
        status:
          terminal === 'succeeded' ? 'handled' : terminal === 'failed' ? 'failed' : 'canceled',
      };
      if (terminal === 'succeeded')
        targetHistory.push({
          id: 'late-answer',
          role: 'assistant',
          userTurnId: 'turn-1',
          timestamp: '2026-07-20T00:01:00.000Z',
          items: [{ type: 'text', text: 'late success' }],
          fileDiff: [],
          finished: true,
        });
      harness.notifyTargetHistory();
      await harness.coordinator.idle();
      expect(status()).toBe(terminal);
      expect(read().pending).toEqual([]);
      expect(read().completion).toEqual(rootResult);
      expect(
        harness.histories
          .get(harness.requesterSessionId)
          ?.filter((row) => row.role === 'assistant')
          .map((row) => row.id)
      ).toEqual(continuationIds);
      await harness.coordinator.stop();
    }
  );

  it('does not let an in-flight progress read write after the owning worker stops', async () => {
    let signalRead: () => void = () => {};
    let releaseRead: () => void = () => {};
    const readStarted = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const harness = await makeHarness({
      operationKind: 'session_create',
      beforeTargetMetaRead: async () => {
        signalRead();
        await readGate;
      },
    });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      store.cancel(harness.requesterSessionId, 'review-round-1');
    } finally {
      store.close();
    }
    harness.coordinator.start();
    const wake = harness.coordinator.wake('observe-owner-stop');
    await readStarted;
    const closing = harness.coordinator.stop();
    expect(() => harness.coordinator.start()).toThrow('shutdown is not complete');
    releaseRead();
    await closing;
    await wake;
    expect(harness.histories.get(harness.requesterSessionId)).toEqual([]);
  });

  it('keeps progress pending until the terminal Loro write is flushed', async () => {
    const options = { operationKind: 'session_create' as const, failProgressFlush: true };
    const harness = await makeHarness(options);
    const targetHistory = harness.histories.get(harness.targetSessionId);
    if (!targetHistory) throw new Error('missing target fixture');
    targetHistory.push({
      id: 'answer',
      role: 'assistant',
      userTurnId: 'turn-1',
      timestamp: '2026-07-20T00:01:00.000Z',
      items: [{ type: 'text', text: 'done' }],
      fileDiff: [],
      finished: true,
    });
    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(queuedResults(store, 'workspace-1' as WorkspaceId)).toHaveLength(1);
      expect(
        store.listPendingProgress('workspace-1' as WorkspaceId, 'machine-1' as MachineId)
      ).toHaveLength(1);
    } finally {
      store.close();
    }
    options.failProgressFlush = false;
    harness.coordinator.start();
    await harness.coordinator.idle();
    await harness.coordinator.stop();
    const recovered = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      expect(
        recovered.listPendingProgress('workspace-1' as WorkspaceId, 'machine-1' as MachineId)
      ).toEqual([]);
    } finally {
      recovered.close();
    }
  });

  it('retries failed terminal progress writes after delivery without needing another history event', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const harness = await makeHarness({
      operationKind: 'session_create',
      deadlineAt: '2026-07-19T23:59:59.000Z',
    });
    const targetHistory = harness.histories.get(harness.targetSessionId);
    const targetTurn = targetHistory?.[0];
    if (!targetHistory || !targetTurn) throw new Error('missing target fixture');
    targetHistory[0] = { ...targetTurn, status: 'processing' };
    harness.coordinator.start();
    await harness.coordinator.idle();
    harness.setProgressWriteFailures(1);
    targetHistory[0] = { ...targetTurn, status: 'failed' };
    harness.notifyTargetHistory();
    await harness.coordinator.idle();
    const status = () =>
      harness.histories
        .get(harness.requesterSessionId)
        ?.flatMap((row) => row.items ?? [])
        .find((item) => item.type === 'operation_progress')?.items[0]?.status;
    expect(status()).toBe('running');
    await vi.advanceTimersByTimeAsync(5_000);
    await harness.coordinator.idle();
    expect(status()).toBe('failed');
    await harness.coordinator.stop();
  });

  it('publishes live session_chat progress through created, running, steer handoff, and succeeded, then settles', async () => {
    const harness = await makeHarness({
      operationKind: 'session_chat',
      targetInputDurable: true,
      acceptedInputDurable: true,
    });
    const targetHistory = harness.histories.get(harness.targetSessionId)!;
    const progressItem = () =>
      harness.histories
        .get(harness.requesterSessionId)
        ?.find((entry) => entry.id === 'operation-progress:requester-1:review-round-1')
        ?.items?.find((item) => item.type === 'operation_progress');
    const pendingProgress = () => {
      const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        return store.listPendingProgress('workspace-1' as WorkspaceId, 'machine-1' as MachineId);
      } finally {
        store.close();
      }
    };

    harness.coordinator.start();
    try {
      await harness.coordinator.idle();
      expect(progressItem()).toEqual({
        type: 'operation_progress',
        operationId: 'review-round-1',
        operationKind: 'session_chat',
        items: [{ target: { sessionId: 'target-1', userTurnId: 'turn-1' }, status: 'created' }],
      });

      targetHistory[0] = { ...targetHistory[0]!, status: 'processing' };
      harness.notifyTargetHistory();
      await harness.coordinator.idle();
      expect(progressItem()).toMatchObject({ items: [{ status: 'running' }] });

      targetHistory[0] = { ...targetHistory[0]!, status: 'handled' };
      targetHistory.push(
        {
          id: 'assistant:turn-1',
          role: 'assistant',
          userTurnId: 'turn-1',
          timestamp: '2026-07-20T00:00:01.000Z',
          items: [{ type: 'text', text: 'partial' }],
          fileDiff: [],
          finished: true,
        },
        {
          id: 'turn-steer',
          role: 'user',
          timestamp: '2026-07-20T00:00:02.000Z',
          items: [{ type: 'text', text: 'follow-up' }],
          fileDiff: [],
          status: 'processing',
        },
        {
          id: 'assistant:turn-steer',
          role: 'assistant',
          userTurnId: 'turn-steer',
          timestamp: '2026-07-20T00:00:03.000Z',
          items: [{ type: 'text', text: 'working' }],
          fileDiff: [],
          finished: false,
        }
      );
      harness.metas.set(harness.targetSessionId, {
        ...harness.metas.get(harness.targetSessionId)!,
        steerOperationLedger: {
          'steer:turn-steer': {
            operationId: 'steer:turn-steer',
            userTurnId: 'turn-steer',
            expectedTurnId: 'assistant:turn-1',
            cancellationPolicy: 'promote',
            phase: 'settled',
            delivery: 'applied',
            status: 'processing',
            updatedAt: TEST_NOW_MS,
          },
        },
      });
      harness.notifyTargetHistory();
      await harness.coordinator.idle();
      expect(progressItem()).toMatchObject({ items: [{ status: 'running' }] });

      targetHistory[targetHistory.length - 1] = {
        ...targetHistory[targetHistory.length - 1]!,
        items: [{ type: 'text', text: 'final reply' }],
        finished: true,
      };
      harness.notifyTargetHistory();
      await harness.coordinator.idle();
      expect(progressItem()).toMatchObject({
        operationKind: 'session_chat',
        items: [{ status: 'succeeded' }],
      });
      expect(pendingProgress()).toEqual([]);
    } finally {
      await harness.coordinator.stop();
    }
  });

  it.each(['delivery_unknown', 'user_stop'] as const)(
    'updates and settles session_chat progress on %s, including when target metadata is absent on settlement',
    async (outcome) => {
      const harness = await makeHarness({
        operationKind: 'session_chat',
        targetInputDurable: true,
        acceptedInputDurable: true,
      });
      const targetHistory = harness.histories.get(harness.targetSessionId)!;
      const progressStatus = () =>
        harness.histories
          .get(harness.requesterSessionId)
          ?.flatMap((row) => row.items ?? [])
          .find((item) => item.type === 'operation_progress')?.items[0]?.status;
      const pendingProgress = () => {
        const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
        try {
          return store.listPendingProgress('workspace-1' as WorkspaceId, 'machine-1' as MachineId);
        } finally {
          store.close();
        }
      };

      targetHistory[0] = { ...targetHistory[0]!, status: 'processing' };
      harness.coordinator.start();
      try {
        await harness.coordinator.idle();
        expect(progressStatus()).toBe('running');

        harness.setProgressWriteFailures(3);
        targetHistory[0] =
          outcome === 'delivery_unknown'
            ? { ...targetHistory[0]!, status: 'delivery_unknown' }
            : { ...targetHistory[0]!, status: 'canceled', cancellationReason: 'user_stop' };
        harness.notifyTargetHistory();
        await harness.coordinator.idle();
        expect(progressStatus()).toBe('running');
        expect(pendingProgress()).toHaveLength(1);

        harness.metas.delete(harness.targetSessionId);
        await harness.coordinator.wake('retry-without-target-meta');
        await harness.coordinator.idle();
        expect(progressStatus()).toBe(outcome === 'delivery_unknown' ? 'failed' : 'cancelled');
        expect(pendingProgress()).toEqual([]);
      } finally {
        await harness.coordinator.stop();
      }
    }
  );

  it('settles session_chat_many with non-materialized failures cleanly without publishing empty cards', async () => {
    const harness = await makeHarness({ operationKind: 'session_chat_many' });
    const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      store.accept({
        workspaceId: 'workspace-1' as WorkspaceId,
        ownerMachineId: 'machine-1' as MachineId,
        requesterSessionId: harness.requesterSessionId,
        requesterUserId: 'user-1',
        operationId: 'chat-batch-rejected',
        kind: 'session_chat_many',
        canonicalCommand: { items: ['invalid', 'reverse'] },
        frozenContinuationConfig: { inputConfig: {} },
        initiatorChainDepth: 0,
        createdAt: '2026-07-20T00:00:00.000Z',
        deadlineAt: '2026-07-21T00:00:00.000Z',
        items: [
          {
            status: 'failed',
            label: 'Bad item',
            error: { code: 'INVALID_ITEM', message: 'Invalid item', retryable: false },
          },
          {
            status: 'failed',
            label: 'Sender loop',
            error: {
              code: 'REVERSE_CHAT_FORBIDDEN',
              message: 'Reverse forbidden',
              retryable: false,
            },
          },
        ],
      });
    } finally {
      store.close();
    }

    harness.coordinator.start();
    try {
      await harness.coordinator.idle();
      expect(
        harness.histories
          .get(harness.requesterSessionId)
          ?.find((entry) => entry.id === 'operation-progress:requester-1:chat-batch-rejected')
      ).toBeUndefined();
      const verifyStore = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
      try {
        expect(
          verifyStore
            .listPendingProgress('workspace-1' as WorkspaceId, 'machine-1' as MachineId)
            .some((op) => op.operationId === 'chat-batch-rejected')
        ).toBe(false);
      } finally {
        verifyStore.close();
      }
    } finally {
      await harness.coordinator.stop();
    }
  });
});

it('reprojects a crashed submitting batch as unknown without starting model work', async () => {
  const h = await makeHarness();
  const store = new LodyOperationStore(h.storePath, () => TEST_NOW_MS);
  const input = {
    workspaceId: h.coordinatorOptions.workspaceId,
    sessionId: h.requesterSessionId,
    userId: 'user-1',
    inputId: 'human',
    kind: 'human' as const,
    config: { prompt: 'request' },
  };
  store.inbox.activate(input.workspaceId, 'old');
  store.finish(h.requesterSessionId, 'review-round-1', { type: 'result', value: { items: [] } });
  store.settleProgress(h.requesterSessionId, 'review-round-1');
  store.inbox.accept(input);
  store.inbox.begin(input, 'old-exec', 'old');
  const batch = store.inbox.prepare(input, 'old')!;
  store.inbox.fence(batch, 'old-exec');
  h.histories.set(h.requesterSessionId, [
    {
      id: `operation-batch:${batch.batchId}`,
      role: 'system',
      timestamp: '2026-07-20T00:00:00Z',
      items: [
        {
          type: 'operation_completion_batch',
          batchId: batch.batchId,
          memberCount: 1,
          members: [],
          deliveryStatus: 'prepared',
        },
      ],
      fileDiff: [],
      finished: true,
    },
  ]);
  store.close();
  h.coordinator.start();
  try {
    await h.coordinator.idle();
    expect(h.histories.get(h.requesterSessionId)?.[0]?.items?.[0]).toMatchObject({
      deliveryStatus: 'unknown',
    });
    expect(h.histories.get(h.requesterSessionId)).toHaveLength(1);
    expect(h.continueSession).not.toHaveBeenCalled();
    await h.coordinator.wake('duplicate');
    expect(h.histories.get(h.requesterSessionId)).toHaveLength(1);
  } finally {
    await h.coordinator.stop();
  }
});

it('recovers failed native close through the coordinator without resubmitting transport', async () => {
  const harness = await makeHarness();
  harness.coordinator.start();
  await harness.coordinator.idle();
  const bridge = (
    harness.coordinator as unknown as {
      inbox: import('./inbox/legacy').OperationInboxLegacy;
    }
  ).inbox;
  const store = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
  const input = {
    workspaceId: 'workspace-1',
    sessionId: harness.requesterSessionId,
    userId: 'user-1',
    inputId: 'fresh-human',
    kind: 'human' as const,
    config: { prompt: 'request' },
  };
  store.finish(harness.requesterSessionId, 'review-round-1', {
    type: 'result',
    value: { items: [] },
  });
  await bridge.accept(input);
  const owner = await bridge.openExecution(input, 'execution');
  const batch = owner.batch!;
  expect(batch.memberCount).toBe(1);
  const received: string[] = [];
  await owner.submit(() => received.push(batch.batchId));
  const db = new Database(harness.storePath);
  db.exec(
    "CREATE TRIGGER review_settle_outage BEFORE UPDATE OF state ON inbox_batches WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT,'settlement outage'); END;"
  );
  await owner.finish('normal');
  await expect(harness.coordinator.stop()).rejects.toThrow('Inbox Scope release failed');
  db.exec('DROP TRIGGER review_settle_outage');
  await harness.coordinator.recoverStop();
  expect(db.prepare('SELECT state FROM inbox_batches WHERE batch_id=?').get(batch.batchId)).toEqual(
    { state: 'settled' }
  );
  expect(received).toEqual([batch.batchId]);
  expect(await bridge.close()).toBeUndefined();
  harness.coordinator.start();
  await harness.coordinator.idle();
  await harness.coordinator.stop();
  db.close();
  store.close();
});

describe('native coordinator failure boundaries', () => {
  it.each([
    'retry',
    'deadline',
    'deadline-interrupt',
    'deadline-mixed-interrupt',
    'progress',
    'progress-interrupt',
    'progress-mixed-interrupt',
  ] as const)(
    'preserves Cause and durable Operation state at the %s boundary',
    async (scenario) => {
      const store = new LodyOperationStore(':memory:', () => TEST_NOW_MS);
      const interrupted = scenario.endsWith('interrupt');
      const cause = interrupted
        ? scenario.includes('mixed')
          ? Cause.combine(Cause.fail(new Error('cleanup failure')), Cause.interrupt(99))
          : Cause.interrupt(99)
        : Cause.combine(
            Cause.fail(new Error('storage failure')),
            Cause.die(new Error('adapter defect'))
          );
      const warnings: unknown[] = [];
      const operation = store.accept({
        workspaceId: 'workspace-1' as WorkspaceId,
        ownerMachineId: 'machine-1' as MachineId,
        requesterSessionId: 'requester-1' as SessionId,
        requesterUserId: 'user-1',
        operationId: 'cause-boundary',
        kind: scenario.startsWith('progress') ? 'session_create' : 'session_chat',
        canonicalCommand: { scenario },
        frozenContinuationConfig: { inputConfig: {} },
        initiatorChainDepth: 0,
        createdAt: new Date(TEST_NOW_MS).toISOString(),
        deadlineAt: new Date(
          TEST_NOW_MS + (scenario.startsWith('deadline') ? 0 : 60000)
        ).toISOString(),
        items: [
          {
            status: 'active',
            target: { sessionId: 'target-1' as SessionId, userTurnId: 'input-1' },
            inputDurable: true,
          },
        ],
      }).operation;
      const activity: CoordinatorActivity['Service'] = {
        wake: () => Effect.void,
        signal: () => Effect.void,
        arm: () => Effect.void,
        cancel: () => Effect.void,
        cancelWhere: () => Effect.void,
        has: () => false,
        hasPending: () => false,
        drain: Effect.void,
      };
      const ports: CoordinatorPorts['Service'] = {
        active: () => true,
        now: () => TEST_NOW_MS,
        claimToken: 'claim',
        metadata: () => Effect.failCause(cause),
        session: () => Effect.fail(new Error('unexpected history access')),
        execution: () => ({}),
        receipts: Effect.succeed([]),
        wakeInbox: Effect.void,
        confirmReadable: () => Effect.void,
        materialize: () => Effect.void,
        warn: (_message, detail) =>
          Effect.sync(() => {
            warnings.push(detail);
          }),
      };
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const repository = yield* OperationRepository;
              const scope = yield* Effect.scope;
              const materializations = yield* FiberMap.make<string, void, never>();
              const permits = yield* Semaphore.make(5);
              const core = new CoordinatorWorkflow(
                { workspaceId: operation.workspaceId, machineId: operation.ownerMachineId },
                ports,
                repository,
                activity,
                scope,
                materializations,
                permits
              );
              const exit = yield* Effect.exit(
                scenario.startsWith('progress')
                  ? core.writeOperationProgress(operation)
                  : core.reconcileOperation(operation)
              );
              const persisted = yield* repository.get(
                operation.requesterSessionId,
                operation.operationId
              );
              if (scenario === 'deadline') {
                expect(Exit.isSuccess(exit)).toBe(true);
                expect(persisted).toMatchObject({
                  state: 'finished',
                  completion: { type: 'error', error: { code: 'COORDINATOR_FAILED' } },
                });
              } else {
                expect(persisted.state).toBe('active');
                if (scenario === 'progress') {
                  expect(Exit.isSuccess(exit)).toBe(true);
                  expect(warnings).toEqual([cause]);
                } else {
                  expect(Exit.isFailure(exit) && exit.cause).toEqual(cause);
                  expect(warnings).toEqual([]);
                }
              }
            }).pipe(Effect.provide(operationRepositoryLayer(store)))
          )
        );
      } finally {
        store.close();
      }
    }
  );

  it('isolates an undecodable receipt batch so healthy receipts, active Operations, and wakeInbox still progress, then recovers once readable', async () => {
    const store = new LodyOperationStore(':memory:', () => TEST_NOW_MS);
    const warnings: Array<{ message: string; cause: unknown }> = [];
    const appliedActions: Array<{ sessionId: SessionId; batchId: string; status: string }> = [];
    let wakeInboxCount = 0;
    let badSessionBroken = true;

    const badSessionId = 'session-corrupt' as SessionId;
    const goodReceiptSessionId = 'session-healthy-receipt' as SessionId;
    const requesterSessionId = 'requester-healthy' as SessionId;
    const targetSessionId = 'target-healthy' as SessionId;
    const decodeError = new Error(
      'Decode error: (text diff retains 80 items but state only has 0)'
    );

    const batches: InboxBatch[] = [
      {
        workspaceId: 'workspace-1',
        sessionId: badSessionId,
        userId: 'user-1',
        inputId: 'input-bad',
        kind: 'automatic',
        config: {},
        batchId: 'batch-corrupt',
        revision: 1,
        owner: 'owner-1',
        watermark: 1,
        memberCount: 1,
        chainDepth: 1,
        state: 'settled',
      },
      {
        workspaceId: 'workspace-1',
        sessionId: goodReceiptSessionId,
        userId: 'user-1',
        inputId: 'input-good',
        kind: 'automatic',
        config: {},
        batchId: 'batch-healthy',
        revision: 1,
        owner: 'owner-1',
        watermark: 2,
        memberCount: 1,
        chainDepth: 1,
        state: 'settled',
      },
    ];

    const op = store.accept({
      workspaceId: 'workspace-1' as WorkspaceId,
      ownerMachineId: 'machine-1' as MachineId,
      requesterSessionId,
      requesterUserId: 'user-1',
      operationId: 'healthy-op',
      kind: 'session_chat',
      canonicalCommand: { prompt: 'ping' },
      frozenContinuationConfig: { inputConfig: {} },
      initiatorChainDepth: 0,
      createdAt: new Date(TEST_NOW_MS).toISOString(),
      deadlineAt: new Date(TEST_NOW_MS + 60_000).toISOString(),
      items: [
        {
          status: 'active',
          target: { sessionId: targetSessionId, userTurnId: 'turn-1' },
          inputDurable: true,
        },
      ],
    }).operation;

    const makeSessionHistory = (sessionId: SessionId): CoordinatorHistory => ({
      meta: { id: sessionId } as SessionMeta,
      readTurn: () => Effect.succeed({ state: 'missing' }),
      readTurnOutput: () =>
        Effect.succeed(
          sessionId === targetSessionId
            ? ([
                {
                  id: 'turn-1',
                  role: 'user',
                  status: 'completed',
                  timestamp: new Date(TEST_NOW_MS).toISOString(),
                  items: [{ type: 'text', text: 'ping' }],
                  fileDiff: [],
                },
                {
                  id: 'assistant-1',
                  role: 'assistant',
                  userTurnId: 'turn-1',
                  status: 'completed',
                  finished: true,
                  timestamp: new Date(TEST_NOW_MS + 1000).toISOString(),
                  items: [{ type: 'text', text: 'done' }],
                  fileDiff: [],
                },
              ] as SessionHistoryInput[])
            : []
        ),
      applyHistoryAction: (action) =>
        Effect.sync(() => {
          if (action.kind === 'operation-batch-status') {
            appliedActions.push({
              sessionId,
              batchId: action.batchId,
              status: action.status,
            });
          }
        }),
      flushLocalWrites: Effect.void,
      observe: () => Effect.succeed(Effect.void),
    });

    const activity: CoordinatorActivity['Service'] = {
      wake: () => Effect.void,
      signal: () => Effect.void,
      arm: () => Effect.void,
      cancel: () => Effect.void,
      cancelWhere: () => Effect.void,
      has: () => false,
      hasPending: () => false,
      drain: Effect.void,
    };
    const ports: CoordinatorPorts['Service'] = {
      active: () => true,
      now: () => TEST_NOW_MS,
      claimToken: 'claim',
      metadata: (id) => Effect.succeed({ meta: { id } as SessionMeta }),
      session: (id) =>
        id === badSessionId && badSessionBroken
          ? Effect.fail(decodeError)
          : Effect.succeed(makeSessionHistory(id)),
      execution: () => ({}),
      receipts: Effect.succeed(batches),
      depthLimited: Effect.succeed([]),
      acknowledgeDepthLimited: () => Effect.void,
      wakeInbox: Effect.sync(() => {
        wakeInboxCount += 1;
      }),
      confirmReadable: () => Effect.void,
      materialize: () => Effect.void,
      warn: (message, cause) =>
        Effect.sync(() => {
          warnings.push({ message, cause });
        }),
    };

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const repository = yield* OperationRepository;
            const scope = yield* Effect.scope;
            const materializations = yield* FiberMap.make<string, void, never>();
            const permits = yield* Semaphore.make(5);
            const core = new CoordinatorWorkflow(
              { workspaceId: op.workspaceId, machineId: op.ownerMachineId },
              ports,
              repository,
              activity,
              scope,
              materializations,
              permits
            );

            yield* core.reconcile('wake-1');
            expect(appliedActions).toEqual([
              { sessionId: goodReceiptSessionId, batchId: 'batch-healthy', status: 'settled' },
            ]);
            expect(yield* repository.get(requesterSessionId, op.operationId)).toMatchObject({
              state: 'finished',
            });
            expect(wakeInboxCount).toBe(1);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]?.message).toContain('batch-corrupt');
            expect(warnings[0]?.message).toContain(badSessionId);

            yield* core.reconcile('wake-2');
            expect(warnings).toHaveLength(1);
            expect(wakeInboxCount).toBe(2);

            badSessionBroken = false;
            yield* core.reconcile('wake-3');
            expect(appliedActions).toEqual([
              { sessionId: goodReceiptSessionId, batchId: 'batch-healthy', status: 'settled' },
              { sessionId: badSessionId, batchId: 'batch-corrupt', status: 'settled' },
            ]);
          }).pipe(Effect.provide(operationRepositoryLayer(store)))
        )
      );
    } finally {
      store.close();
    }
  });

  it('isolates an active Operation whose target cannot decode so sibling Operations still settle', async () => {
    const store = new LodyOperationStore(':memory:', () => TEST_NOW_MS);
    const warnings: Array<{ message: string; cause: unknown }> = [];
    let wakeInboxCount = 0;
    let badTargetBroken = true;

    const badTargetId = 'target-corrupt' as SessionId;
    const goodTargetId = 'target-healthy' as SessionId;
    const badOp = store.accept({
      workspaceId: 'workspace-1' as WorkspaceId,
      ownerMachineId: 'machine-1' as MachineId,
      requesterSessionId: 'requester-bad' as SessionId,
      requesterUserId: 'user-1',
      operationId: 'op-bad',
      kind: 'session_chat',
      canonicalCommand: { prompt: 'bad' },
      frozenContinuationConfig: { inputConfig: {} },
      initiatorChainDepth: 0,
      createdAt: new Date(TEST_NOW_MS).toISOString(),
      deadlineAt: new Date(TEST_NOW_MS + 60_000).toISOString(),
      items: [
        {
          status: 'active',
          target: { sessionId: badTargetId, userTurnId: 'turn-bad' },
          inputDurable: true,
        },
      ],
    }).operation;
    const goodOp = store.accept({
      workspaceId: 'workspace-1' as WorkspaceId,
      ownerMachineId: 'machine-1' as MachineId,
      requesterSessionId: 'requester-good' as SessionId,
      requesterUserId: 'user-1',
      operationId: 'op-good',
      kind: 'session_chat',
      canonicalCommand: { prompt: 'good' },
      frozenContinuationConfig: { inputConfig: {} },
      initiatorChainDepth: 0,
      createdAt: new Date(TEST_NOW_MS).toISOString(),
      deadlineAt: new Date(TEST_NOW_MS + 60_000).toISOString(),
      items: [
        {
          status: 'active',
          target: { sessionId: goodTargetId, userTurnId: 'turn-good' },
          inputDurable: true,
        },
      ],
    }).operation;

    const makeSessionHistory = (sessionId: SessionId, userTurnId: string): CoordinatorHistory => ({
      meta: { id: sessionId } as SessionMeta,
      readTurn: () => Effect.succeed({ state: 'missing' }),
      readTurnOutput: () =>
        Effect.succeed([
          {
            id: userTurnId,
            role: 'user',
            status: 'completed',
            timestamp: new Date(TEST_NOW_MS).toISOString(),
            items: [{ type: 'text', text: 'hi' }],
            fileDiff: [],
          },
          {
            id: `assistant-${userTurnId}`,
            role: 'assistant',
            userTurnId,
            status: 'completed',
            finished: true,
            timestamp: new Date(TEST_NOW_MS + 1000).toISOString(),
            items: [{ type: 'text', text: 'ok' }],
            fileDiff: [],
          },
        ] as SessionHistoryInput[]),
      applyHistoryAction: () => Effect.void,
      flushLocalWrites: Effect.void,
      observe: () => Effect.succeed(Effect.void),
    });

    const activity: CoordinatorActivity['Service'] = {
      wake: () => Effect.void,
      signal: () => Effect.void,
      arm: () => Effect.void,
      cancel: () => Effect.void,
      cancelWhere: () => Effect.void,
      has: () => false,
      hasPending: () => false,
      drain: Effect.void,
    };
    const ports: CoordinatorPorts['Service'] = {
      active: () => true,
      now: () => TEST_NOW_MS,
      claimToken: 'claim',
      metadata: (id) => Effect.succeed({ meta: { id } as SessionMeta }),
      session: (id) => {
        if (id === badTargetId && badTargetBroken) {
          return Effect.fail(new Error('Decode error: target state corrupt'));
        }
        return Effect.succeed(
          makeSessionHistory(id, id === badTargetId ? 'turn-bad' : 'turn-good')
        );
      },
      execution: () => ({}),
      receipts: Effect.succeed([]),
      depthLimited: Effect.succeed([]),
      acknowledgeDepthLimited: () => Effect.void,
      wakeInbox: Effect.sync(() => {
        wakeInboxCount += 1;
      }),
      confirmReadable: () => Effect.void,
      materialize: () => Effect.void,
      warn: (message, cause) =>
        Effect.sync(() => {
          warnings.push({ message, cause });
        }),
    };

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const repository = yield* OperationRepository;
            const scope = yield* Effect.scope;
            const materializations = yield* FiberMap.make<string, void, never>();
            const permits = yield* Semaphore.make(5);
            const core = new CoordinatorWorkflow(
              { workspaceId: badOp.workspaceId, machineId: badOp.ownerMachineId },
              ports,
              repository,
              activity,
              scope,
              materializations,
              permits
            );

            yield* core.reconcile('wake-1');
            expect(
              yield* repository.get(badOp.requesterSessionId, badOp.operationId)
            ).toMatchObject({
              state: 'active',
            });
            expect(
              yield* repository.get(goodOp.requesterSessionId, goodOp.operationId)
            ).toMatchObject({
              state: 'finished',
            });
            expect(wakeInboxCount).toBe(1);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]?.message).toContain('op-bad');
            expect(warnings[0]?.message).toContain('requester-bad');

            yield* core.reconcile('wake-2');
            expect(warnings).toHaveLength(1);

            badTargetBroken = false;
            yield* core.reconcile('wake-3');
            expect(
              yield* repository.get(badOp.requesterSessionId, badOp.operationId)
            ).toMatchObject({
              state: 'finished',
            });
          }).pipe(Effect.provide(operationRepositoryLayer(store)))
        )
      );
    } finally {
      store.close();
    }
  });

  it.each([
    ['receipt', 'pure'],
    ['receipt', 'mixed'],
    ['operation', 'pure'],
    ['operation', 'mixed'],
  ] as const)(
    'propagates %s %s interrupts out of reconcile without swallowing them',
    async (boundary, kind) => {
      const store = new LodyOperationStore(':memory:', () => TEST_NOW_MS);
      const warnings: unknown[] = [];
      const interruptCause =
        kind === 'mixed'
          ? Cause.combine(Cause.fail(new Error('decode failure')), Cause.interrupt(99))
          : Cause.interrupt(99);

      if (boundary === 'operation') {
        store.accept({
          workspaceId: 'workspace-1' as WorkspaceId,
          ownerMachineId: 'machine-1' as MachineId,
          requesterSessionId: 'requester-int' as SessionId,
          requesterUserId: 'user-1',
          operationId: 'op-int',
          kind: 'session_chat',
          canonicalCommand: { prompt: 'int' },
          frozenContinuationConfig: { inputConfig: {} },
          initiatorChainDepth: 0,
          createdAt: new Date(TEST_NOW_MS).toISOString(),
          deadlineAt: new Date(TEST_NOW_MS + 60_000).toISOString(),
          items: [
            {
              status: 'active',
              target: { sessionId: 'target-int' as SessionId, userTurnId: 'turn-int' },
              inputDurable: true,
            },
          ],
        });
      }

      const batches: InboxBatch[] =
        boundary === 'receipt'
          ? [
              {
                workspaceId: 'workspace-1',
                sessionId: 'session-int',
                userId: 'user-1',
                inputId: 'input-int',
                kind: 'automatic',
                config: {},
                batchId: 'batch-int',
                revision: 1,
                owner: 'owner-1',
                watermark: 1,
                memberCount: 1,
                chainDepth: 1,
                state: 'settled',
              },
            ]
          : [];

      const activity: CoordinatorActivity['Service'] = {
        wake: () => Effect.void,
        signal: () => Effect.void,
        arm: () => Effect.void,
        cancel: () => Effect.void,
        cancelWhere: () => Effect.void,
        has: () => false,
        hasPending: () => false,
        drain: Effect.void,
      };
      const ports: CoordinatorPorts['Service'] = {
        active: () => true,
        now: () => TEST_NOW_MS,
        claimToken: 'claim',
        metadata: () => Effect.failCause(interruptCause),
        session: () => Effect.fail(new Error('unexpected session access')),
        execution: () => ({}),
        receipts: Effect.succeed(batches),
        depthLimited: Effect.succeed([]),
        acknowledgeDepthLimited: () => Effect.void,
        wakeInbox: Effect.void,
        confirmReadable: () => Effect.void,
        materialize: () => Effect.void,
        warn: (_message, cause) =>
          Effect.sync(() => {
            warnings.push(cause);
          }),
      };

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const repository = yield* OperationRepository;
              const scope = yield* Effect.scope;
              const materializations = yield* FiberMap.make<string, void, never>();
              const permits = yield* Semaphore.make(5);
              const core = new CoordinatorWorkflow(
                {
                  workspaceId: 'workspace-1' as WorkspaceId,
                  machineId: 'machine-1' as MachineId,
                },
                ports,
                repository,
                activity,
                scope,
                materializations,
                permits
              );

              const exit = yield* Effect.exit(core.reconcile('interrupt-check'));
              expect(Exit.isFailure(exit)).toBe(true);
              if (Exit.isFailure(exit)) {
                expect(Cause.hasInterrupts(exit.cause)).toBe(true);
              }
              expect(warnings).toEqual([]);
            }).pipe(Effect.provide(operationRepositoryLayer(store)))
          )
        );
      } finally {
        store.close();
      }
    }
  );
});

it('closes Inbox and SQLite even when an execution drain has a release failure', async () => {
  const h = await makeHarness();
  h.coordinatorOptions.executionService.drainInboxExecutions = () =>
    SessionExecutionService.prototype.drainInboxExecutions.call({
      ownedWork: new Set(),
      turnControl: {
        values: () => [{ data: { releaseFailure: new Error('terminate failed') } }],
      },
      deps: { logger: h.logger },
    } as never);
  h.coordinator.start();
  await h.coordinator.idle();
  const internal = h.coordinator as unknown as {
    inbox: { wake(): Promise<void> };
    store: LodyOperationStore | null;
  };
  const inbox = internal.inbox;
  await expect(h.coordinator.stop()).resolves.toBeUndefined();
  expect(internal.store).toBeNull();
  await expect(inbox.wake()).rejects.toBeDefined();
});

it('wakes coordinator for delegated child completion while viewed, but stays silent on direct user turns in the child', async () => {
  const h = await makeHarness();

  h.metas.set(h.requesterSessionId, {
    ...h.metas.get(h.requesterSessionId)!,
    bot: { version: 1 },
    latestUserMsgId: 'coord-root-turn',
    lastHandledUserMsgId: 'coord-root-turn',
  });
  h.metas.set(h.targetSessionId, {
    ...h.metas.get(h.targetSessionId)!,
    title: 'Fix button alignment',
    openedBySessionId: h.requesterSessionId,
    processingUserMsgId: 'turn-1',
  });

  (
    h.coordinatorOptions.workspaceDocument as unknown as {
      getPresenceStates: () => Record<string, unknown>;
    }
  ).getPresenceStates = () => ({
    viewer1: {
      kind: 'session-viewing',
      userId: 'user-1',
      instanceId: 'inst-1',
      sessionId: h.targetSessionId,
      since: TEST_NOW_MS - 1_000,
      updatedAt: TEST_NOW_MS,
    },
  });
  h.coordinatorOptions.listSessionMetas = async () => [...h.metas.values()];
  h.coordinatorOptions.readBotWorkItems = async () => ({});

  h.coordinator.start();
  await h.coordinator.idle();

  h.histories.set(h.targetSessionId, [
    {
      id: 'turn-1',
      role: 'user',
      timestamp: '2026-07-20T00:00:00.000Z',
      items: [{ type: 'text', text: 'work' }],
      fileDiff: [],
      status: 'handled',
    },
    {
      id: 'assistant:turn-1',
      role: 'assistant',
      userTurnId: 'turn-1',
      timestamp: '2026-07-20T00:00:02.000Z',
      items: [{ type: 'text', text: 'Initial delegated implementation done.' }],
      fileDiff: [],
      finished: true,
    },
  ]);
  h.metas.set(h.targetSessionId, {
    ...h.metas.get(h.targetSessionId)!,
    processingUserMsgId: undefined,
    lastHandledUserMsgId: 'turn-1',
  });

  await h.coordinator.wake('target-finished-1');
  await h.coordinator.idle();
  await vi.waitFor(() => {
    expect(h.continueSession).toHaveBeenCalledTimes(1);
  });

  h.histories.set(h.targetSessionId, [
    ...(h.histories.get(h.targetSessionId) ?? []),
    {
      id: 'human-turn-2',
      role: 'user',
      userId: 'user-1',
      author: { v: 1, kind: 'human', userId: 'user-1' },
      timestamp: '2026-07-20T00:01:00.000Z',
      items: [{ type: 'text', text: 'Also update the hover state and open a PR.' }],
      fileDiff: [],
      status: 'handled',
    },
    {
      id: 'assistant:human-turn-2',
      role: 'assistant',
      userTurnId: 'human-turn-2',
      timestamp: '2026-07-20T00:01:05.000Z',
      items: [{ type: 'text', text: 'Updated hover state and opened PR #42.' }],
      fileDiff: [],
      finished: true,
    },
  ]);
  h.metas.set(h.targetSessionId, {
    ...h.metas.get(h.targetSessionId)!,
    latestUserMsgId: 'human-turn-2',
    lastHandledUserMsgId: 'human-turn-2',
    processingUserMsgId: undefined,
  });

  await h.coordinator.wake('direct-human-turn-finished');
  await h.coordinator.idle();

  expect(h.continueSession).toHaveBeenCalledTimes(1);

  const expectedOpId = buildDirectChildCompletionOperationId(h.targetSessionId, 'human-turn-2');
  const inspectStore = new LodyOperationStore(h.storePath, () => TEST_NOW_MS, {
    maintenance: false,
  });
  const directRow = (inspectStore as unknown as { db: Database.Database }).db
    .prepare('SELECT operation_id FROM inbox_results WHERE session_id = ? AND operation_id = ?')
    .get(h.requesterSessionId, expectedOpId);
  inspectStore.close();
  expect(directRow).toBeUndefined();

  h.histories.set(h.targetSessionId, [
    ...(h.histories.get(h.targetSessionId) ?? []),
    {
      id: 'human-turn-3-cancelled',
      role: 'user',
      userId: 'user-1',
      author: { v: 1, kind: 'human', userId: 'user-1' },
      timestamp: '2026-07-20T00:02:00.000Z',
      items: [{ type: 'text', text: 'Never mind' }],
      fileDiff: [],
      status: 'canceled',
      cancellationReason: 'user_stop',
    },
  ]);
  h.metas.set(h.targetSessionId, {
    ...h.metas.get(h.targetSessionId)!,
    latestUserMsgId: 'human-turn-3-cancelled',
    lastHandledUserMsgId: 'human-turn-3-cancelled',
    processingUserMsgId: undefined,
  });

  await h.coordinator.wake('direct-human-turn-cancelled');
  await h.coordinator.idle();
  expect(h.continueSession).toHaveBeenCalledTimes(1);

  await h.coordinator.stop();
});

it('finalizes standalone session_create items as fire-and-forget without waiting or enqueueing an inbox wake', async () => {
  const harness = await makeHarness({ targetInputDurable: true });
  const standaloneTargetId = 'standalone-target' as SessionId;
  harness.metas.set(standaloneTargetId, {
    id: standaloneTargetId,
    workspaceId: 'workspace-1' as WorkspaceId,
    machineId: 'machine-1' as MachineId,
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    parentConversationId: null,
    latestUserMsgId: 'standalone-turn-1',
  });
  // Only the user turn exists — the assistant has NOT finished yet.
  harness.histories.set(standaloneTargetId, [
    {
      id: 'standalone-turn-1',
      role: 'user',
      timestamp: '2026-07-20T00:00:00.000Z',
      items: [{ type: 'text', text: 'independent analysis' }],
      fileDiff: [],
      status: 'pending',
    },
  ]);

  const seedStore = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
  seedStore.accept({
    workspaceId: 'workspace-1' as WorkspaceId,
    ownerMachineId: 'machine-1' as MachineId,
    requesterSessionId: harness.requesterSessionId,
    requesterUserId: 'user-1',
    operationId: 'standalone-create-op',
    kind: 'session_create',
    canonicalCommand: { prompt: 'independent analysis', standalone: true },
    frozenContinuationConfig: {
      inputConfig: { cliType: 'builtin', agentType: 'codex', chainDepth: 0 },
    },
    initiatorChainDepth: 0,
    createdAt: '2026-07-19T00:00:00.000Z',
    deadlineAt: '2026-07-21T00:00:00.000Z',
    items: [
      {
        status: 'active',
        target: { sessionId: standaloneTargetId, userTurnId: 'standalone-turn-1' },
        inputDurable: true,
      },
    ],
  });
  seedStore.close();

  harness.coordinator.start();
  try {
    await harness.coordinator.wake('reconcile-standalone');
    await harness.coordinator.idle();
    const inspectStore = new LodyOperationStore(harness.storePath, () => TEST_NOW_MS);
    try {
      const finished = inspectStore.get(harness.requesterSessionId, 'standalone-create-op');
      expect(finished).toMatchObject({
        state: 'finished',
        completion: {
          type: 'result',
          value: {
            items: [
              {
                status: 'succeeded',
                target: { sessionId: standaloneTargetId, userTurnId: 'standalone-turn-1' },
                standalone: true,
              },
            ],
          },
        },
      });
      const unread = inspectStore.inbox.unreadCompleted(
        {
          workspaceId: 'workspace-1' as WorkspaceId,
          sessionId: harness.requesterSessionId,
          userId: 'user-1',
        },
        20
      );
      expect(unread.members.some((entry) => entry.operationId === 'standalone-create-op')).toBe(
        false
      );
      // Operation progress publishes 'created' (not prematurely 'succeeded') and settles immediately,
      // even if a target started running before finalization.
      expect(inspectStore.listPendingProgress('machine-1' as MachineId)).toEqual([]);
      const progressRow = harness.histories
        .get(harness.requesterSessionId)
        ?.find((row) => row.id === 'operation-progress:requester-1:standalone-create-op');
      expect(progressRow?.items).toEqual([
        {
          type: 'operation_progress',
          operationId: 'standalone-create-op',
          operationKind: 'session_create',
          items: [
            {
              target: { sessionId: standaloneTargetId, userTurnId: 'standalone-turn-1' },
              status: 'created',
            },
          ],
        },
      ]);
      // Standalone progress also settles when a pre-existing progress card had already reached 'running'.
      expect(
        progressIsSettled(
          finished,
          {
            id: 'operation-progress:requester-1:standalone-create-op',
            role: 'system',
            timestamp: '2026-07-20T00:00:00.000Z',
            items: [
              {
                type: 'operation_progress',
                operationId: 'standalone-create-op',
                operationKind: 'session_create',
                items: [
                  {
                    target: { sessionId: standaloneTargetId, userTurnId: 'standalone-turn-1' },
                    status: 'running',
                  },
                ],
              },
            ],
            fileDiff: [],
          },
          new Map()
        )
      ).toBe(true);
      // Mixed-batch cancellation strips standalone items from synced completion history.
      expect(
        operationInboxCompletion({
          type: 'cancelled',
          partial: {
            items: [
              {
                status: 'succeeded',
                target: { sessionId: standaloneTargetId, userTurnId: 'standalone-turn-1' },
                standalone: true,
              },
              {
                status: 'cancelled',
                target: { sessionId: 'target-2' as SessionId, userTurnId: 'turn-2' },
              },
            ],
          },
        })
      ).toEqual({
        type: 'cancelled',
        partial: {
          items: [
            {
              status: 'cancelled',
              target: { sessionId: 'target-2' as SessionId, userTurnId: 'turn-2' },
            },
          ],
        },
      });
    } finally {
      inspectStore.close();
    }
  } finally {
    await harness.coordinator.stop();
  }
});
