import { selectPendingQueueEdits, selectPendingQueueSends } from '../src/lib/session-send-status';
import vectors from '../../shared/src/session-input-vectors.json';
import {
  indexQueuedTurnIds,
  ownerInputVisible,
  setOwnerEditing,
  prepareOwnerInput,
  sessionInputDocument,
  projectedQueue,
} from '../src/lib/session-queue-owner';
import { promptShortcutDatabaseName } from '../src/lib/prompt-shortcut-storage';
import { encryptedDispatchSigner } from './helpers/encrypted-dispatch-signer';
import { createRoostHistoryCache, roostHistoryDatabase } from '../src/lib/roost-history-cache';
import {
  encryptedRoostReplicaDbName,
  ROOST_HISTORY_REPLICA_DB_PREFIX,
} from '../src/lib/roost-replica/db-names';
import { createHistoryWriter } from '@lody/shared/history-writer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { LoroRepo } from 'loro-repo';
import { createLoroSessionData, createRoostDirectoryRow } from '@lody/shared/session-data';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  queueDestinationId,
  sessionInputEvidence,
  sessionQueueFingerprint,
  type SessionQueueOperation,
  getMachineRoomId,
  getSessionRoomId,
} from '@lody/shared';
import { createConversationSession } from '../src/lib/conversation-view';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import { deliverUserTurn } from '../src/lib/session-send-delivery';
import { createWorkspacePendingSends } from '../src/providers/workspace-pending-sends';
import { acceptSessionUserTurn } from '../src/lib/session-send-admission';
import { createSessionSubmission } from '../src/lib/session-submission';
import * as nativeAttachment from '../src/lib/electron-local-attachment';
import * as electron from '../src/lib/electron';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  e2eeAccessLoss,
  removeEncryptedWorkspaceLocalData,
  retainEncryptedWorkspaceCleanup,
} from '../src/lib/e2ee-member-removal';
import { resolveWorkspaceRuntimeCacheIdentity } from '../src/providers/create-workspace-runtime';
import { encryptedLocalInstance, encryptedLocalNamespace } from '../src/lib/e2ee-local-data';
import { createEagerSyncHighWaterStore } from '../src/lib/eager-sync-high-water-cache';
import {
  createAcceptedSessionInputs,
  SessionInputNotSentError,
  type SessionInputDiagnostic,
} from '../src/lib/session-accepted-inputs';
import {
  createCloudCanonicalInputStorage,
  isExplicitCanonicalRefusal,
  isTransientCanonicalSendError,
} from '../src/lib/cloud-canonical-input-storage';
import {
  createAppServerInputPorts,
  createMemoryInputEchoStore,
  deleteLegacySessionInputRow,
  drainLegacySessionInputs,
  mapAppServerReceipt,
  resolveLegacySessionInputDatabase,
  type AppServerInputReceipt,
  type AppServerPendingInput,
} from '../src/lib/app-server-input-owner';
import {
  createSessionInputStorage,
  SESSION_INPUT_DATABASE,
} from '../src/lib/session-input-storage';
import {
  canUseCanonicalInputForSend,
  cloudInputRefusalI18nKey,
  createWorkspaceAcceptedInputs,
  extractCanonicalTurnRunConfig,
} from '../src/lib/workspace-accepted-inputs';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { initI18n } from '../src/i18n';
import { cancelSessionTurn } from '../src/lib/session-send-delivery';
import {
  setCanonicalWorkspaceTransportProvider,
  type CanonicalWorkspaceInputTransport,
} from '../src/providers/canonical-app-server-registry';
import type { PendingSessionSend } from '../src/lib/session-pending-sends';
import type {
  AgentConfigId,
  SessionHistory,
  SessionId,
  SessionInputBlock,
  SessionMeta,
} from '@lody/shared';
import type { SessionInputAcceptanceResult, SessionTurn } from '@lody/shared/session-data';

const cleanup: (() => Promise<void>)[] = [];
const releaseOnCleanup: (() => void)[] = [];
afterEach(async () => {
  for (const release of releaseOnCleanup.splice(0)) release();
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  releaseOnCleanup.push(resolve);
  return { promise, resolve };
};
const send = (id = 'input-1', overrides: Partial<PendingSessionSend> = {}): PendingSessionSend => ({
  id,
  sessionId: 'input-session' as SessionId,
  workspaceId: 'input-workspace',
  sequence: 1,
  targetMachineId: 'target-machine' as PendingSessionSend['targetMachineId'],
  historyBackend: 'roost',
  entry: {
    id,
    role: 'user',
    userId: 'source-user',
    timestamp: '2026-10-13T00:00:00.000Z',
    status: 'pending',
    read: false,
    finished: true,
    fileDiff: [],
    items: [{ type: 'text', text: id }],
    inputConfig: {
      cliType: 'builtin',
      agentType: 'codex',
      inputBlocks: [{ type: 'text', text: id }],
    },
  } as SessionHistory,
  delivery: { kind: 'dispatch' },
  attachments: [],
  ...overrides,
});
const when = (
  owner: Pick<ReturnType<typeof createAcceptedSessionInputs>, 'subscribe' | 'getSnapshot'>,
  predicate: () => boolean
) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (predicate()) {
        unsubscribe();
        resolve();
      }
    };
    const unsubscribe = owner.subscribe(check);
    check();
  });
function harness(
  options: {
    factory?: IDBFactory;
    accountId?: string;
    write?: (
      input: PendingSessionSend,
      signal: AbortSignal
    ) => Promise<SessionInputAcceptanceResult>;
    lookup?: (
      input: PendingSessionSend,
      signal: AbortSignal
    ) => Promise<SessionInputAcceptanceResult>;
    deliver?: (input: PendingSessionSend, signal: AbortSignal) => Promise<void>;
    visible?: () => boolean;
    paused?: boolean;
    lock?: <T>(sessionId: SessionId, signal: AbortSignal, work: () => Promise<T>) => Promise<T>;
    canceled?: () => void;
    confirmed?: (input: PendingSessionSend) => void;
  } = {}
) {
  const diagnostics: (SessionInputDiagnostic & { event: string })[] = [];
  const factory = options.factory ?? new IDBFactory();
  const storage = createSessionInputStorage(
    options.accountId ?? 'input-account',
    'input-workspace',
    factory
  );
  if (options.canceled) {
    const patch = storage.patch;
    storage.patch = async (id, value) => {
      const result = await patch(id, value);
      if (value.canceled) options.canceled?.();
      return result;
    };
  }
  const resources = createSessionSendResources({
    acquire: async () => {
      throw new Error('No session store needed in this storage/coordination test');
    },
    releaseRef: () => {},
  });
  const accepted = new Map<string, SessionHistory>();
  const delivered: string[] = [];
  const owner = createAcceptedSessionInputs({
    storage,
    resources,
    paused: options.paused,
    lock: options.lock ?? (async (_sessionId, _signal, work) => work()),
    write:
      options.write ??
      (async (input) => {
        accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      }),
    lookup:
      options.lookup ??
      (async (input) =>
        accepted.has(input.id)
          ? { status: 'accepted', turnId: input.id, active: true }
          : { status: 'unobserved' }),
    deliver:
      options.deliver ??
      (async (input) => {
        delivered.push(input.id);
      }),
    confirmed: options.confirmed,
    visible: async () => options.visible?.() ?? false,
    unknownMessage: () => 'Original send has no confirmed outcome',
    diagnose: (_level, event, details) => diagnostics.push({ event, ...details }),
  });
  cleanup.push(async () => {
    await owner.dispose();
    await resources.dispose();
  });
  return { storage, resources, owner, accepted, delivered, factory, diagnostics };
}

async function workspaceHarness(options: {
  versioned?: {
    backend: 'loro' | 'roost';
    request: NonNullable<WorkspaceRuntime['requestSessionQueueOperation']>;
  };
  accept(
    entry: SessionTurn,
    owner: ReturnType<typeof createLoroSessionData>
  ): Promise<SessionInputAcceptanceResult>;
  beforeAcquire?: () => Promise<void>;
  newSession?: boolean;
  paused?: boolean;
  leaseQueued?: () => void;
  queuePublished?: () => void;
  onDelivered?: (sessionId: SessionId, turnId: string) => void;
}) {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('BroadcastChannel', undefined);
  let tail = Promise.resolve();
  let leased = false;
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        _name: string,
        args: { signal: AbortSignal },
        work: () => Promise<unknown>
      ) => {
        const prior = tail,
          done = gate();
        tail = done.promise;
        if (leased) options.leaseQueued?.();
        await prior;
        if (args.signal.aborted) {
          done.resolve();
          throw new DOMException('Canceled', 'AbortError');
        }
        leased = true;
        try {
          return await work();
        } finally {
          leased = false;
          done.resolve();
        }
      },
    },
  });
  const input = send('first'),
    sessionId = input.sessionId;
  const repo = await LoroRepo.create({});
  const ownerDoc = new LoroDoc();
  const owner = createLoroSessionData({
    sessionId,
    doc: ownerDoc,
    writer: createHistoryWriter(ownerDoc),
  });
  const delivered: string[] = [];
  if (!options.newSession)
    await repo.upsertDocMeta(getSessionRoomId(sessionId), {
      id: sessionId,
      machineId: input.targetMachineId,
      historyBackend: options.versioned?.backend ?? 'roost',
      userId: 'source-user',
    });
  await repo.upsertDocMeta(getMachineRoomId(input.targetMachineId!), {
    protocolCapabilities: {
      ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      e2eeRoostStreams: 1,
      ...(options.versioned && { sessionQueueOperations: 1, sessionInputOwnership: 1 }),
    },
  });
  const handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
  const conversation = createConversationSession(handle.doc, {
    sessionId,
    backendKind: options.versioned?.backend ?? 'roost',
    createSessionData: () => ({
      ...owner,
      history: { ...owner.history },
      inputAcceptance: {
        targetMachineId: input.targetMachineId,
        accept: (entry) => options.accept(entry, owner),
        acceptAndDispatch: async (entry) => {
          const receipt = await options.accept(entry, owner);
          if (receipt.status === 'accepted' && receipt.active) {
            delivered.push(entry.id);
            await repo.upsertDocMeta(getSessionRoomId(sessionId), { latestUserMsgId: entry.id });
          }
          return receipt;
        },
        lookup: async (entry) =>
          (await owner.history.readTurn(entry.id)).state === 'ready'
            ? { status: 'accepted', turnId: entry.id, active: true }
            : { status: 'unobserved' },
      },
    }),
  });
  const store = {
    historyBackend: options.versioned?.backend ?? ('roost' as const),
    doc: handle.doc,
    sessionData: conversation.sessionData,
    history: conversation.history,
    getState: () => conversation.mirror.getState(),
    setState: (change: never) => conversation.mirror.setState(change),
    waitUntilSynced: async () => {},
  };
  const makeRuntime = (signer?: ReturnType<typeof encryptedDispatchSigner>) => {
    const resources = createSessionSendResources({
      acquire: async () => {
        await options.beforeAcquire?.();
        return store as never;
      },
      releaseRef: () => {},
    });
    const writer = createDirectWorkspaceWriter({
      repo,
      acquireSessionStore: async () => store as never,
      releaseSessionStoreRef: () => {},
      acquirePreviewVisualCommentStore: async () => {
        throw new Error('unused');
      },
      releasePreviewVisualCommentStoreRef: () => {},
    });
    const enqueueQueue = writer.enqueueSessionMessage;
    writer.enqueueSessionMessage = async (...args) => {
      await enqueueQueue(...args);
      options.queuePublished?.();
    };
    const runtime = {
      repo,
      writer,
      sendResources: resources,
      ...(options.versioned && {
        requestSessionQueueOperation: options.versioned.request,
        accountId: 'source-user',
        contentMode: 'plaintext',
        peekSessionStore: () => store,
      }),
      ...(signer && {
        contentMode: 'e2ee',
        prepareEncryptedDispatch: signer.prepareEncryptedDispatch,
        attachmentToken: async () => 'attachment-grant',
      }),
      workspaceId: input.workspaceId,
      requestSessionDispatchTurn: async (_machineId: unknown, request: { userTurnId: string }) => {
        delivered.push(request.userTurnId);
        return { accepted: true };
      },
    } as unknown as WorkspaceRuntime;
    const pending = createWorkspacePendingSends({
      runtime,
      paused: options.paused,
      accountId: signer || options.versioned ? 'source-user' : 'input-account',
      ...(signer && {
        localIdentity: {
          accountId: 'source-user',
          workspaceId: input.workspaceId,
          genesisHash: '11'.repeat(32),
          signingPublicKey: '22'.repeat(32),
        },
      }),
      workspaceId: input.workspaceId,
      token: () => null,
      localMachineId: () => input.targetMachineId ?? null,
      onDelivered: options.onDelivered,
    });
    runtime.pendingSends = pending;
    cleanup.push(async () => {
      await pending.dispose();
      await resources.dispose();
    });
    return { runtime, pending };
  };
  cleanup.push(async () => {
    conversation.dispose();
    ownerDoc.free();
    await repo.unloadDoc(getSessionRoomId(sessionId));
    await repo.destroy();
  });
  return {
    input,
    sessionId,
    repo,
    owner,
    conversation,
    delivered,
    makeRuntime,
    doc: handle.doc,
    store,
  };
}

async function hydrateTurn(
  history: ReturnType<typeof createConversationSession>['history'],
  id: string
) {
  await new Promise<void>((resolve) => {
    const check = () => {
      if (history.indexOf(id) < 0) return;
      off();
      resolve();
    };
    const off = history.subscribe(check);
    check();
  });
  const range = history.acquireRange(0, 1);
  await range.ready;
  return () => range.release();
}

describe.each(['loro', 'roost'] as const)('versioned Session input (%s)', (backend) => {
  const neverLegacy = async () => {
    throw new Error('Legacy acceptance must not own this version');
  };
  it.each([
    { kind: 'guide', paused: false },
    { kind: 'guide', paused: true },
    { kind: 'dispatch', paused: false },
    { kind: 'dispatch', paused: true },
  ] as const)(
    'delivers legacy mq via $kind with its original identity (paused=$paused)',
    async ({ kind, paused }) => {
      const { input, sessionId, owner, delivered, makeRuntime } = await workspaceHarness({
        versioned: {
          backend,
          request: async () => {
            throw new Error('Legacy queue transfer must not create a new dispatch');
          },
        },
        accept: async (entry, history) => {
          await history.commands.appendTurn(entry);
          return { status: 'accepted', turnId: entry.id, active: true };
        },
      });
      const { runtime, pending } = makeRuntime();
      const id = queueDestinationId(input.id, paused);
      const entry = {
        ...input.entry,
        id,
        status: kind === 'guide' ? ('pending_apply' as const) : ('pending' as const),
      };
      const delivery = kind === 'guide' ? { kind, expectedTurnId: 'assistant-active' } : { kind };
      runtime.requestSessionSteer = async (_, request) => {
        delivered.push(request.userTurnId);
        return {
          type: 'session/steer_response',
          sessionId,
          userTurnId: request.userTurnId,
          applied: true,
          disposition: 'applied',
        };
      };
      const admission = await acceptSessionUserTurn(runtime, sessionId, entry, {
        ...delivery,
        source: 'mq',
      });
      expect(admission).toBe(backend === 'roost' ? 'pending' : 'written');
      if (admission === 'written') await deliverUserTurn(runtime, { sessionId, entry, delivery });
      else await when(pending, () => !pending.has(id) || !!pending.getSnapshot()[0]?.error);
      expect(delivered).toEqual([paused ? 'queue-resend:first' : 'first']);
      expect(await owner.history.readTurn(id)).toMatchObject({ state: 'ready', turn: { id } });
    }
  );

  it.each([
    { paused: false, resend: false, matched: false },
    { paused: true, resend: true, matched: false },
    { paused: false, resend: false, matched: true },
    { paused: true, resend: true, matched: true },
    // A conflicting cleanup or Stop can pause the row after the edit.
    { paused: false, resend: true, matched: true },
    // The pre-Stop turn alone cannot confirm a paused edit.
    { paused: true, resend: false, matched: true },
  ])(
    'keeps unconfirmed edits after legacy removal (paused=$paused, resend=$resend, matched=$matched)',
    async ({ paused, resend, matched }) => {
      const { input, sessionId, owner, doc, store, makeRuntime, delivered } =
        await workspaceHarness({
          versioned: { backend, request: neverLegacy },
          accept: neverLegacy,
        });
      const { runtime, pending } = makeRuntime();
      const old = send('old').entry;
      await runtime.writer.enqueueSessionMessage(sessionId, {
        task: 'old',
        userTurnId: input.id,
        userId: old.userId,
        timestamp: old.timestamp,
        paused,
        acpSessionConfig: old.inputConfig,
      });
      const cid = store.getState().mq![0]!.$cid;
      const sender = doc.fork();
      const before = sender.version();
      sender.getMovableList('mq').delete(0, 1);
      sender.commit();
      const admission = await acceptSessionUserTurn(
        runtime,
        sessionId,
        input.entry,
        { kind: 'queue' },
        undefined,
        {
          task: 'first',
          userTurnId: input.id,
          userId: old.userId,
          acpSessionConfig: input.entry.inputConfig,
        },
        undefined,
        undefined,
        { cid, paused }
      );
      expect(admission).toBe('pending');
      await when(
        pending,
        () => !pending.hasSession(sessionId) || !!pending.getSnapshot()[0]?.error
      );
      expect(store.getState().mq).toMatchObject([{ task: 'first', $cid: cid, paused }]);
      expect(selectPendingQueueEdits(pending.getSnapshot(), sessionId).size).toBe(0);
      expect(
        selectPendingQueueSends(
          pending.getSnapshot(),
          sessionId,
          new Map([[cid, store.getState().mq![0]!]])
        )
      ).toEqual([]);
      await pending.dispose();
      doc.import(sender.export({ mode: 'update', from: before }));
      sender.free();
      const destination = queueDestinationId(input.id, resend);
      await owner.commands.appendTurn({ ...(matched ? input.entry : old), id: destination });
      const restored = makeRuntime().pending;
      await restored.resume();
      const drafts = selectPendingQueueSends(restored.getSnapshot(), sessionId, new Map());
      expect(drafts).toMatchObject([
        { entry: input.entry, persisted: true, inputState: 'unknown' },
      ]);
      const id = drafts[0]!.id;
      expect(id).not.toBe(input.id);
      restored.retry(id);
      const release = await hydrateTurn(store.history, destination);
      try {
        expect(store.history.turn(0)?.id).toBe(destination);
        await restored.acknowledgeLanded([id, destination]);
        const retained = !matched || (paused && !resend);
        expect(restored.has(id)).toBe(retained);
        expect(restored.hasSession(sessionId)).toBe(false);
        if (retained) await restored.cancel(id);
      } finally {
        release();
      }
      expect(restored.getSnapshot()).toEqual([]);
      expect(store.getState().mq).toEqual([]);
      expect(await owner.history.count()).toBe(1);
      expect(delivered).toEqual([]);
    }
  );

  it('projects the same owner, Steer and queue events from the renderer mirror', async () => {
    const fixture = await workspaceHarness({
      accept: neverLegacy,
      versioned: { backend, request: neverLegacy },
    });
    const { doc, store } = fixture;
    const { receipt: base, history, queued, historyFingerprint } = vectors;
    const { operationId, inputId, revisionId } = base;
    doc.getList('inputQueue').push(queued);
    for (const e of vectors.events) {
      doc.getMap('inputQueueHeads').set(inputId, e.missingHead ? 'next' : operationId);
      doc.getMap('inputQueueClaims').set(revisionId, e.missingClaim ? 'other' : operationId);
      const receipts = doc.getMap('inputQueueReceipts');
      if (e.missingReceipt) receipts.delete(operationId);
      else
        receipts.set(operationId, {
          ...base,
          ...(e.destinationId && { destinationId: e.destinationId }),
          ...(e.state && { state: e.state }),
          ...(e.outcome && { outcome: e.outcome }),
          ...(e.delivery && { delivery: { historyFingerprint, ...e.delivery } }),
        });
      doc.commit();
      const state = store.getState();
      const proof = sessionInputEvidence(
        sessionInputDocument(state),
        history.id,
        e.changedRevision ? queued.revisionId : revisionId
      );
      expect(
        {
          inputResult: proof?.inputResult ?? null,
          delivery: proof?.delivery ?? null,
          delivered: proof?.delivered ?? false,
          status: proof?.status ?? null,
        },
        e.name
      ).toEqual(e.want);
      expect(
        projectedQueue(state).map((row) => [row.$cid, row.task]),
        e.name
      ).toEqual([[queued.revisionId, 'new']]);
    }
  });

  it('keeps the exact Steer until both a matching decision and the matching user body replace it, including after reopen', async () => {
    let first: SessionQueueOperation | undefined;
    const fixture = await workspaceHarness({
      accept: neverLegacy,
      versioned: {
        backend,
        request: async (op) => {
          first ??= op;
          throw new Error('Lost storage reply');
        },
      },
    });
    const { input, sessionId, doc, store, owner } = fixture;
    const original = fixture.makeRuntime();
    expect(
      await acceptSessionUserTurn(original.runtime, sessionId, input.entry, {
        kind: 'guide',
        expectedTurnId: 'assistant-active',
      })
    ).toBe('pending');
    await when(original.pending, () => !!original.pending.getSnapshot()[0]?.error);
    expect(first).toMatchObject({
      operationId: 'dispatch:first',
      command: {
        action: 'dispatch',
        inputId: input.id,
        historyBackend: backend,
        expectedTurnId: 'assistant-active',
        body: {
          task: 'first',
          acpSessionConfig: { prompt: 'first', inputBlocks: [{ type: 'text', text: 'first' }] },
        },
      },
    });
    expect(original.pending.getSnapshot()[0]).toMatchObject({
      operation: first,
      inputState: 'unknown',
      persisted: true,
    });
    await original.pending.dispose();
    const op = first!;
    const fingerprint = sessionQueueFingerprint(input.workspaceId, backend, op);
    const revisionId = 'qr1:' + fingerprint;
    const receipt = {
      ...vectors.receipt,
      fingerprint,
      revisionId,
      operationId: op.operationId,
      inputId: input.id,
      destinationId: input.id,
      outcome: 'submitting',
      delivery: {
        phase: 'steering',
        executionId: 'assistant-active',
        generation: 3,
        historyFingerprint: vectors.historyFingerprint,
      },
    };
    doc.getMap('inputQueueReceipts').set(op.operationId, receipt);
    doc.getMap('inputQueueClaims').set(revisionId, op.operationId);
    doc.getMap('inputQueueHeads').set(input.id, 'not-this-operation');
    doc.commit();
    const restored = fixture.makeRuntime();
    await restored.pending.resume();
    await when(
      restored.pending,
      () => restored.pending.getSnapshot()[0]?.inputState === 'confirmed'
    );
    expect(restored.pending.getSnapshot()[0]).toMatchObject({
      operation: op,
      inputState: 'confirmed',
    });
    expect(fixture.delivered).toEqual([]);
    await owner.commands.appendTurn({ ...input.entry, queueRevisionId: revisionId });
    const release = await hydrateTurn(store.history, input.id);
    try {
      expect(store.history.turn(0)).toMatchObject({ id: input.id, queueRevisionId: revisionId });
      await restored.pending.acknowledgeLanded([input.id]);
      expect(restored.pending.has(input.id)).toBe(true);
      doc.getMap('inputQueueHeads').set(input.id, op.operationId);
      doc.commit();
      expect(
        sessionInputEvidence(sessionInputDocument(store.getState()), input.id, revisionId)
      ).toMatchObject({ inputResult: 'steer_confirming' });
      await restored.pending.acknowledgeLanded([input.id]);
      expect(restored.pending.getSnapshot()).toEqual([]);
      const storage = createSessionInputStorage('source-user', input.workspaceId);
      try {
        expect(await storage.list()).toEqual([]);
      } finally {
        await storage.close();
      }
    } finally {
      release();
    }
  });

  it.each(['owner downgrade', 'machine changed'])(
    'never falls back or retargets a saved attempt when %s',
    async (change) => {
      const fixture = await workspaceHarness({
        accept: neverLegacy,
        paused: true,
        versioned: { backend, request: neverLegacy },
      });
      const { repo, input, sessionId } = fixture;
      const first = fixture.makeRuntime();
      await acceptSessionUserTurn(first.runtime, sessionId, input.entry, { kind: 'dispatch' });
      await when(first.pending, () => !!first.pending.getSnapshot()[0]?.persisted);
      const op = first.pending.getSnapshot()[0]?.operation;
      expect(op?.command).toMatchObject({
        action: 'dispatch',
        inputId: input.id,
        historyBackend: backend,
      });
      await first.pending.dispose();
      if (change === 'machine changed')
        await repo.upsertDocMeta(getSessionRoomId(sessionId), { machineId: 'other-machine' });
      else
        await repo.upsertDocMeta(getMachineRoomId(input.targetMachineId!), {
          protocolCapabilities: { sessionInputDispatch: 1 },
        });
      const next = fixture.makeRuntime();
      await next.pending.resume();
      await when(next.pending, () => !!next.pending.getSnapshot()[0]?.error);
      expect(next.pending.getSnapshot()[0]).toMatchObject({
        operation: op,
        inputState: 'failed',
        entry: { id: input.id, items: [{ text: 'first' }] },
      });
      expect(fixture.delivered).toEqual([]);
      expect(await fixture.owner.history.count()).toBe(0);
      expect(projectedQueue(fixture.store.getState())).toEqual([]);
    }
  );

  it('keeps a rejected save as a local draft, never using a lease read from another window', async () => {
    const revisionId = vectors.queued.revisionId;
    const fixture = await workspaceHarness({
      accept: neverLegacy,
      versioned: {
        backend,
        request: async (op) => {
          const fingerprint = sessionQueueFingerprint('input-workspace', backend, op);
          const receipt = {
            fingerprint,
            operationId: op.operationId,
            inputId: 'first',
            revisionId,
            action: op.command.action,
          };
          return {
            type: 'session/queue-operation_response',
            sessionId: op.sessionId,
            receipt:
              op.command.action === 'lock'
                ? { ...receipt, state: 'accepted' }
                : { ...receipt, state: 'rejected', outcome: 'version_conflict' },
          };
        },
      },
    });
    const { input, sessionId, doc, store } = fixture;
    doc.getList('inputQueue').push({
      ...vectors.queued,
      workspaceId: input.workspaceId,
      userId: input.entry.userId!,
      sessionId,
      machineId: input.targetMachineId!,
      inputId: input.id,
      lease: { id: 'foreign-window', startedAt: 12 },
    });
    doc.commit();
    const editor = fixture.makeRuntime();
    const other = fixture.makeRuntime();
    const save = (runtime: WorkspaceRuntime) =>
      acceptSessionUserTurn(
        runtime,
        sessionId,
        input.entry,
        { kind: 'queue' },
        undefined,
        { task: 'first', userTurnId: 'first', acpSessionConfig: input.entry.inputConfig },
        undefined,
        undefined,
        { cid: revisionId }
      );
    await expect(save(other.runtime)).rejects.toThrow();
    expect(other.pending.getSnapshot()).toEqual([]);
    await setOwnerEditing(editor.runtime, sessionId, revisionId, true);
    await save(editor.runtime);
    await when(editor.pending, () => !!editor.pending.getSnapshot()[0]?.error);
    const saved = editor.pending.getSnapshot()[0];
    expect(saved).toMatchObject({
      inputState: 'failed',
      persisted: true,
      operation: { command: { action: 'save', revisionId, body: { task: 'first' } } },
    });
    expect(saved?.owner?.leaseId).not.toBe('foreign-window');
    expect(saved?.id).not.toBe(input.id);
    expect(projectedQueue(store.getState())).toMatchObject([{ $cid: revisionId, task: 'new' }]);
    expect(await fixture.owner.history.count()).toBe(0);
  });

  it.each(['confirmed', 'lost reply'])(
    'keeps an enqueue with a %s until the exact version arrives, then releases its durable copy',
    async (outcome) => {
      let op: SessionQueueOperation | undefined;
      const fixture = await workspaceHarness({
        accept: neverLegacy,
        versioned: {
          backend,
          request: async (request) => {
            if (op) throw new Error('the visible version must never reoffer a completed enqueue');
            op = request;
            if (outcome === 'lost reply') throw new Error('response lost after storage');
            const fingerprint = sessionQueueFingerprint('input-workspace', backend, request);
            return {
              type: 'session/queue-operation_response',
              sessionId: request.sessionId,
              receipt: {
                action: 'enqueue',
                operationId: request.operationId,
                inputId: 'first',
                fingerprint,
                sourceFingerprint: vectors.receipt.sourceFingerprint,
                state: 'accepted',
                revisionId: 'qr1:' + fingerprint,
              },
            };
          },
        },
      });
      const { input, sessionId, doc, store } = fixture;
      const { runtime, pending } = fixture.makeRuntime();
      await acceptSessionUserTurn(runtime, sessionId, input.entry, { kind: 'queue' }, undefined, {
        task: 'first',
        userTurnId: 'first',
        acpSessionConfig: input.entry.inputConfig,
      });
      await when(
        pending,
        () =>
          pending.getSnapshot()[0]?.inputState === 'confirmed' || !!pending.getSnapshot()[0]?.error
      );
      expect(pending.getSnapshot()[0]).toMatchObject({
        inputState: outcome === 'confirmed' ? 'confirmed' : 'unknown',
        operation: { command: { action: 'enqueue' } },
      });
      const fingerprint = sessionQueueFingerprint(input.workspaceId, backend, op!);
      const revisionId = 'qr1:' + fingerprint;
      doc.getMap('inputQueueReceipts').set(op!.operationId, {
        action: 'enqueue',
        operationId: op!.operationId,
        inputId: input.id,
        fingerprint,
        sourceFingerprint: vectors.receipt.sourceFingerprint,
        state: 'accepted',
        revisionId,
      });
      const q = doc.getList('inputQueue');
      const row = {
        ...vectors.queued,
        workspaceId: input.workspaceId,
        userId: input.entry.userId!,
        sessionId,
        machineId: input.targetMachineId!,
        inputId: input.id,
      };
      q.push(row);
      doc.commit();
      await pending.acknowledgeLanded([input.id]);
      expect(pending.has(input.id)).toBe(true);
      expect(projectedQueue(store.getState())[0]?.task).toBe('new');
      q.delete(0, 1);
      q.push({
        ...row,
        revisionId,
        body: { task: 'first', acpSessionConfig: { prompt: 'first' } },
      });
      doc.commit();
      await pending.acknowledgeLanded([input.id]);
      expect(pending.getSnapshot()).toEqual([]);
      expect(await fixture.owner.history.count()).toBe(0);
      const storage = createSessionInputStorage('source-user', input.workspaceId);
      try {
        expect(await storage.list()).toEqual([]);
      } finally {
        await storage.close();
      }
    }
  );
});

describe('locally accepted Roost input', () => {
  it('keeps private history shareable without enabling Roost for ordinary chats', async () => {
    const fixture = await workspaceHarness({
      newSession: true,
      accept: async () => {
        throw new Error('no turn');
      },
    });
    const { runtime } = fixture.makeRuntime(encryptedDispatchSigner());
    const { createSession } = createSessionSubmission({
      runtime: { ...runtime, ensureDocStream: async () => {} },
      assertSessionCreateAllowed: () => {},
      recordWorkspaceActivity: () => {},
      publishSessionMeta: () => {},
      readSessionMeta: () => undefined,
      recordChat: () => {},
      onRpcDelivered: () => {},
    });
    const payload = {
      machineId: fixture.input.targetMachineId!,
      userId: 'source-user',
      agentConfigId: 'agent' as AgentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      env: {},
    } as const;
    for (const [id, backend] of [
      ['ps1_private', 'roost'],
      ['ordinary', 'loro'],
    ] as const) {
      const { sessionId } = await createSession({ ...payload, sessionId: id as SessionId });
      expect(
        (await fixture.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta?.historyBackend
      ).toBe(backend);
    }
  });

  it('uploads encrypted file bytes before the Roost owner receives the signed manifest', async () => {
    const fixture = await workspaceHarness({
      accept: async (entry, owner) => {
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    await fixture.repo.upsertDocMeta(getMachineRoomId(fixture.input.targetMachineId!), {
      protocolCapabilities: { ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES, e2eeRoostStreams: 1 },
    });
    const signer = encryptedDispatchSigner();
    const { runtime, pending } = fixture.makeRuntime(signer);
    const body = 'private file contents';
    const parts: Uint8Array[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toContain('session-encrypted-file');
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe('Bearer attachment-grant');
      expect(JSON.stringify([...headers])).not.toContain('original.txt');
      const bytes = new Uint8Array(init.body as Uint8Array);
      parts.push(bytes);
      return Response.json({
        file: {
          type: 'file',
          fileId: 'part-1',
          fileName: 'attachment.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: bytes.length,
          sha256: 'a'.repeat(64),
          textPreview: false,
          transport: 'r2',
          uploadedAt: 1,
        },
      });
    });
    await acceptSessionUserTurn(
      runtime,
      fixture.sessionId,
      fixture.input.entry,
      { kind: 'dispatch' },
      undefined,
      undefined,
      [
        {
          id: 'draft-file',
          kind: 'file',
          name: 'original.txt',
          mimeType: 'text/plain',
          lastModified: 0,
          source: new Blob([body]),
        },
      ]
    );
    await when(pending, () => !pending.has(fixture.input.id) || !!pending.getSnapshot()[0]?.error);
    expect(pending.getSnapshot()).toEqual([]);
    expect(parts).toHaveLength(1);
    expect(new TextDecoder().decode(parts[0])).not.toContain(body);
    expect(signer.signed[0]?.inputConfig.inputBlocks?.[0]).toMatchObject({
      type: 'file',
      transport: 'r2',
      encryption: { parts: ['part-1'] },
    });
    expect(await fixture.owner.history.readAll()).toMatchObject([
      {
        id: fixture.input.id,
        e2eeIntent: expect.any(String),
        inputConfig: signer.signed[0]?.inputConfig,
      },
    ]);
    expect(fixture.delivered).toEqual([fixture.input.id]);
  });

  it.each(['handoff', 'cancel-dispatch', 'cancel-guide'] as const)(
    'never lets the facade reclaim delivery after its row disappears: %s',
    async (phase) => {
      const fixture = await workspaceHarness({
        paused: phase !== 'handoff',
        accept: async (entry, owner) => {
          await owner.commands.appendTurn(entry);
          return { status: 'accepted', turnId: entry.id, active: true };
        },
      });
      const { runtime, pending } = fixture.makeRuntime();
      const guide = phase === 'cancel-guide';
      await acceptSessionUserTurn(
        runtime,
        fixture.sessionId,
        { ...fixture.input.entry, status: guide ? 'pending_apply' : 'pending' },
        guide ? { kind: 'guide', expectedTurnId: 'assistant-target' } : { kind: 'dispatch' }
      );
      if (phase === 'handoff') {
        await when(pending, () => !pending.has(fixture.input.id));
      } else await pending.cancel(fixture.input.id);
      expect(pending.has(fixture.input.id)).toBe(false);
      const entered = gate(),
        release = gate();
      fixture.conversation.sessionData.history.readTurn = async (id) => {
        entered.resolve();
        await release.promise;
        return fixture.owner.history.readTurn(id);
      };
      const submission = createSessionSubmission({
        runtime,
        assertSessionCreateAllowed: () => {},
        recordWorkspaceActivity: () => {},
        publishSessionMeta: () => {},
        readSessionMeta: () => undefined,
        recordChat: () => {},
        onRpcDelivered: () => {},
      });
      const result = guide
        ? submission.requestSessionSteer(fixture.sessionId, 'assistant-target', fixture.input.id)
        : submission.requestSessionDispatch(fixture.sessionId, fixture.input.id);
      expect(
        await Promise.race([
          result.then(() => 'still-owned'),
          entered.promise.then(() => 'reclaimed'),
        ])
      ).toBe('still-owned');
      expect(await fixture.owner.history.count()).toBe(phase === 'handoff' ? 1 : 0);
      expect(
        (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.latestUserMsgId
      ).toBe(phase === 'handoff' ? fixture.input.id : undefined);
      release.resolve();
    }
  );
  it('refuses an older owner before consuming a new-session draft or publishing routing', async () => {
    const fixture = await workspaceHarness({
      newSession: true,
      accept: async () => {
        throw new Error('Older owner must not receive input');
      },
    });
    const { runtime, pending } = fixture.makeRuntime();
    await fixture.repo.upsertDocMeta(getMachineRoomId(fixture.input.targetMachineId!), {
      protocolCapabilities: { sessionHistory: 2, sessionInputAcceptance: 1 },
    });
    const creation = {
      id: fixture.sessionId,
      machineId: fixture.input.targetMachineId,
      historyBackend: 'roost',
      userId: 'source-user',
    } as SessionMeta;
    await expect(
      acceptSessionUserTurn(
        runtime,
        fixture.sessionId,
        fixture.input.entry,
        { kind: 'dispatch' },
        creation
      )
    ).rejects.toBeInstanceOf(SessionInputNotSentError);
    expect(pending.getSnapshot()).toEqual([]);
    expect(
      (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.id
    ).toBeUndefined();
    expect(await fixture.owner.history.count()).toBe(0);
  });
  it.each([false, true])(
    'hands ordinary input to the owner and publishes delivery without source history readback: new session %s',
    async (newSession) => {
      const ownerEntered = gate(),
        releaseOwner = gate(),
        sourceRead = gate(),
        releaseRead = gate();
      const delivered = new Set<string>();
      const fixture = await workspaceHarness({
        newSession,
        onDelivered: (_sessionId, turnId) => delivered.add(turnId),
        accept: async (entry, owner) => {
          ownerEntered.resolve();
          await releaseOwner.promise;
          await owner.commands.appendTurn(entry);
          return { status: 'accepted', turnId: entry.id, active: true };
        },
      });
      const { runtime, pending } = fixture.makeRuntime();
      fixture.conversation.sessionData.history.readTurn = async (id) => {
        sourceRead.resolve();
        await releaseRead.promise;
        return fixture.owner.history.readTurn(id);
      };
      const creation = newSession
        ? ({
            id: fixture.sessionId,
            machineId: fixture.input.targetMachineId,
            historyBackend: 'roost',
            userId: 'source-user',
          } as SessionMeta)
        : undefined;
      await acceptSessionUserTurn(
        runtime,
        fixture.sessionId,
        fixture.input.entry,
        { kind: 'dispatch' },
        creation
      );
      await ownerEntered.promise;
      expect(delivered.size).toBe(0);
      expect(pending.has(fixture.input.id)).toBe(true);
      const confirmed = when(pending, () => delivered.has(fixture.input.id));
      releaseOwner.resolve();
      await confirmed;
      expect(delivered).toEqual(new Set([fixture.input.id]));
      expect(await fixture.owner.history.readTurn(fixture.input.id)).toMatchObject({
        state: 'ready',
        turn: { id: fixture.input.id },
      });
      expect(
        (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.latestUserMsgId
      ).toBe(fixture.input.id);
      expect(fixture.delivered).toEqual([fixture.input.id]);
      releaseRead.resolve();
    }
  );
  it.each(['activate', 'removed'] as const)(
    'recovers committed ordinary input through the owner after a lost activation reply: %s',
    async (outcome) => {
      let committed = false;
      const releaseRead = gate();
      const fixture = await workspaceHarness({
        accept: async (entry, owner) => {
          if (!committed) {
            await owner.commands.appendTurn(entry);
            committed = true;
            throw new Error('activation-reply-lost');
          }
          if (outcome === 'removed')
            await owner.commands.applyHistoryAction({ kind: 'remove-turn', turnId: entry.id });
          return { status: 'accepted', turnId: entry.id, active: outcome === 'activate' };
        },
      });
      fixture.conversation.sessionData.history.readTurn = async (id) => {
        await releaseRead.promise;
        return fixture.owner.history.readTurn(id);
      };
      const { runtime, pending } = fixture.makeRuntime();
      const cancelOptions: unknown[] = [];
      runtime.requestSessionCancel = async (_machine, _session, _turn, options) => {
        cancelOptions.push(options);
        return { success: true };
      };
      await acceptSessionUserTurn(runtime, fixture.sessionId, fixture.input.entry, {
        kind: 'dispatch',
        interruptTurnId: 'assistant-active',
      });
      await when(pending, () => pending.getSnapshot()[0]?.inputState === 'unknown');
      expect(await fixture.owner.history.count()).toBe(1);
      expect(await fixture.owner.history.readTurn(fixture.input.id)).toMatchObject({
        state: 'ready',
        turn: { id: fixture.input.id },
      });
      expect(
        (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.latestUserMsgId
      ).toBeUndefined();
      pending.retry(fixture.input.id);
      if (outcome === 'activate') {
        // A directory entry alone cannot replace the only available local body.
        await when(pending, () => pending.getSnapshot()[0]?.inputState === 'confirmed');
        expect(pending.has(fixture.input.id)).toBe(true);
        releaseRead.resolve();
        const range = fixture.conversation.history.acquireRange(0, 1);
        await range.ready;
        await pending.resume();
        range.release();
      }
      await when(pending, () => !pending.has(fixture.input.id));
      expect(await fixture.owner.history.count()).toBe(outcome === 'activate' ? 1 : 0);
      expect(await fixture.owner.history.readTurn(fixture.input.id)).toMatchObject({
        state: outcome === 'activate' ? 'ready' : 'missing',
      });
      expect(
        (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.latestUserMsgId
      ).toBe(outcome === 'activate' ? fixture.input.id : undefined);
      expect(pending.getSnapshot()).toEqual([]);
      expect(fixture.delivered).toEqual(outcome === 'activate' ? [fixture.input.id] : []);
      expect(cancelOptions).toEqual(
        outcome === 'activate'
          ? [{ timeoutMs: 2_000, cancelId: expect.any(String), pauseInbox: false }]
          : []
      );
      releaseRead.resolve();
    }
  );
  it('appears before storage or owner completion, freezes the input, and keeps one row until authoritative history lands', async () => {
    const entered = gate(),
      release = gate();
    const h = harness({
      write: async (input) => {
        entered.resolve();
        await release.promise;
        h.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    const input = send();
    h.owner.enqueue(input);
    expect(h.owner.getSnapshot()).toMatchObject([
      { id: input.id, inputState: 'saving', entry: { items: [{ text: 'input-1' }] } },
    ]);
    input.entry.items![0] = { type: 'text', text: 'changed-after-acceptance' };
    await entered.promise;
    expect((await h.storage.get(input.id))?.state).toBe('unknown');
    release.resolve();
    await when(
      h.owner,
      () => h.owner.getSnapshot()[0]?.inputState === 'confirmed' && h.delivered.length === 1
    );
    expect(h.accepted.get(input.id)?.items).toEqual([{ type: 'text', text: 'input-1' }]);
    expect(h.owner.getSnapshot()).toHaveLength(1);
    await h.owner.acknowledgeLanded([input.id]);
    expect(h.owner.getSnapshot()).toEqual([]);
    expect(await h.storage.list()).toEqual([]);
  });

  it('queries lost confirmation and retries only the identical immutable input after a missing receipt', async () => {
    const h = harness({
      write: async (input) => {
        h.accepted.set(input.id, structuredClone(input.entry));
        throw new Error('confirmation-lost');
      },
    });
    h.owner.enqueue(send());
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
    expect(h.delivered).toEqual([]);
    expect(h.accepted.size).toBe(1);
    h.owner.retry('input-1');
    await when(
      h.owner,
      () => h.owner.getSnapshot()[0]?.inputState === 'confirmed' && h.delivered.length === 1
    );
    expect(h.accepted.size).toBe(1);
    expect(h.delivered).toEqual(['input-1']);

    let online = false;
    const noReceipt = harness({
      write: async (input) => {
        if (!online) throw new Error('transport-unknown');
        noReceipt.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    noReceipt.owner.enqueue(send('unobserved'));
    await when(noReceipt.owner, () => noReceipt.owner.getSnapshot()[0]?.inputState === 'unknown');
    expect((await noReceipt.storage.get('unobserved'))?.state).toBe('unknown');
    expect(noReceipt.accepted.size).toBe(0);
    expect(noReceipt.delivered).toEqual([]);
    online = true;
    await noReceipt.owner.resume();
    await when(noReceipt.owner, () => noReceipt.delivered.length === 1);
    expect([...noReceipt.accepted.keys()]).toEqual(['unobserved']);
    expect(noReceipt.accepted.get('unobserved')?.items).toEqual([
      { type: 'text', text: 'unobserved' },
    ]);
    expect(noReceipt.delivered).toEqual(['unobserved']);
  });

  it('keeps unknown outcome when its later lookup is refused before starting, and blocks later input', async () => {
    const h = harness({
      write: async () => {
        throw new Error('write-outcome-unknown');
      },
      lookup: async () => {
        throw new SessionInputNotSentError('target-unavailable-now');
      },
    });
    h.owner.enqueue(send('first'));
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
    h.owner.enqueue(send('second'));
    await when(h.owner, () =>
      h.owner
        .getSnapshot()
        .some((row) => row.id === 'first' && row.error === 'target-unavailable-now')
    );
    expect((await h.storage.get('first'))?.state).toBe('unknown');
    expect((await h.storage.get('second'))?.state).toBe('queued');
    expect(h.delivered).toEqual([]);
    // The client log names the input holding the conversation and what waits behind it.
    expect(h.diagnostics).toContainEqual({
      event: 'session_input.stalled',
      sessionId: 'input-session',
      inputId: 'first',
      waiting: 1,
      state: 'unknown',
      stage: 'lookup',
      error: 'target-unavailable-now',
    });
    expect(h.diagnostics.some((entry) => entry.inputId === 'second')).toBe(false);
  });

  const openInputs = (factory: IDBFactory) =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(SESSION_INPUT_DATABASE, 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  it('keeps a bound operation out of the old workspace scan without hiding independent sends', async () => {
    const factory = new IDBFactory();
    const account = 'source-user';
    const workspace = 'input-workspace';
    const seed = createSessionInputStorage(account, workspace, factory);
    const owner = prepareOwnerInput(send('bound', { owner: { operationId: 'dispatch:bound' } }));
    await seed.save(owner);
    const unknown = await seed.patch(owner.id, { state: 'unknown' });
    const legacy = await seed.save(send('safe', { sessionId: 'elsewhere' as SessionId }));
    const edit = await seed.save(
      send('original', {
        id: 'unconfirmed',
        queue: { userTurnId: 'original' },
        queueReplace: { cid: 'cid' },
        delivery: { kind: 'queue' },
      })
    );
    await seed.close();
    // A v1 reader decodes the whole result strictly. One unfamiliar version
    // in this range stops recovery of every Session in the workspace.
    const db = await openInputs(factory);
    try {
      const readScope = (key: IDBValidKey) =>
        new Promise<unknown[]>((resolve, reject) => {
          const query = db
            .transaction('inputs')
            .objectStore('inputs')
            .index('scope')
            .getAll([account, key]);
          query.onsuccess = () => resolve(query.result);
          query.onerror = () => reject(query.error);
        });
      expect(await readScope(workspace)).toEqual([legacy]);
      expect(await readScope([workspace, 2])).toMatchObject([{ id: owner.id }]);
    } finally {
      db.close();
    }
    const restored = createSessionInputStorage(account, workspace, factory);
    expect(await restored.list()).toEqual([unknown, legacy, edit]);
    expect(await restored.list(edit.send.sessionId, 'delivery')).toEqual([unknown]);
    expect(await restored.get(owner.id)).toEqual(unknown);
    await expect(restored.save(send(owner.id))).rejects.toThrow('different content');
    const other = createSessionInputStorage(account, 'other-workspace', factory);
    expect(await other.list()).toEqual([]);
    await other.removeWorkspace();
    expect(await restored.get(owner.id)).toEqual(unknown);
    await restored.removeWorkspace();
    expect(await restored.list()).toEqual([]);
    await Promise.all([restored.close(), other.close()]);
  });

  it('moves a prior v2 checkpoint once and quarantines a conflicting downgrade without losing either copy', async () => {
    const factory = new IDBFactory();
    const account = 'source-user';
    const workspace = 'input-workspace';
    const store = createSessionInputStorage(account, workspace, factory);
    const sendBound = prepareOwnerInput(
      send('bound', { owner: { operationId: 'dispatch:bound' } })
    );
    const bound = await store.save(sendBound);
    const other = await store.save(send('unrelated', { sessionId: 'elsewhere' as SessionId }));
    const db = await openInputs(factory);
    // Earlier builds wrote v2 in the same string key range as v1.
    const writePrior = (row: typeof bound) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction('inputs', 'readwrite');
        tx.objectStore('inputs').add(row);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    try {
      await store.remove(bound.id);
      await writePrior(bound);
      expect(await store.get(bound.id)).toEqual(bound);
      const unknown = { ...bound, state: 'unknown' };
      expect(await store.patch(bound.id, { state: 'unknown' })).toEqual(unknown);
      expect(await store.list()).toEqual([unknown, other]);
      // A v1 client can now write the same ID, but cannot overwrite the frozen operation.
      await writePrior({
        ...other,
        id: bound.id,
        send: {
          ...other.send,
          id: bound.id,
          entry: { ...other.send.entry, id: bound.id },
          sessionId: bound.send.sessionId,
        },
      });
      await expect(store.list(bound.send.sessionId)).rejects.toThrow(
        'reused across protocol versions'
      );
      await expect(store.remove(bound.id)).rejects.toThrow('reused across protocol versions');
      await expect(store.save(sendBound)).rejects.toThrow('reused across protocol versions');
      expect(await store.list(other.send.sessionId)).toEqual([other]);
      expect(await store.list()).toMatchObject([{ id: bound.id, state: 'failed' }, other]);
      const retained = await new Promise<unknown[]>((resolve, reject) => {
        const read = db.transaction('inputs').objectStore('inputs').getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      expect(retained).toHaveLength(3);
      expect(retained).toContainEqual(
        expect.objectContaining({ send: bound.send, state: 'unknown' })
      );
    } finally {
      db.close();
      await store.close();
    }
  });

  it.each(['changed body', 'missing command'])(
    'isolates a damaged versioned record (%s) without overtaking it or replaying it as legacy',
    async (damage) => {
      const factory = new IDBFactory();
      const accountId = 'source-user';
      const seed = createSessionInputStorage(accountId, 'input-workspace', factory);
      const original = prepareOwnerInput(
        send('first', { owner: { operationId: 'dispatch:first' } })
      );
      const first = await seed.save(original);
      // Old readers require v1 and would strip all unknown operation fields.
      expect(first.version).toBe(2);
      expect((await seed.save(send('later'))).version).toBe(1);
      await seed.save(send('independent', { sessionId: 'other-session' as SessionId }));
      await seed.close();
      const db = await openInputs(factory);
      const damaged = structuredClone(first);
      if (damage === 'missing command') delete damaged.send.operation;
      else {
        const command = damaged.send.operation?.command;
        if (command?.action !== 'dispatch') throw Error('missing dispatch');
        command.body.task = 'different body';
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('inputs', 'readwrite');
        const store = tx.objectStore('inputs');
        const read = store.getAll();
        read.onsuccess = () => {
          const stored = read.result.find((r: { id: string }) => r.id === first.id);
          store.put({ ...damaged, workspaceId: stored.workspaceId });
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      const restored = harness({ factory, accountId });
      await restored.owner.resume();
      await when(restored.owner, () => restored.delivered.includes('independent'));
      const damagedBody = restored.owner.getSnapshot().find((row) => row.id === 'first');
      expect(damagedBody).toMatchObject({
        inputState: 'failed',
        entry: { items: [{ type: 'text', text: 'first' }] },
      });
      expect(damagedBody?.operation).toBeUndefined();
      expect(restored.delivered).toEqual(['independent']);
      expect((await restored.storage.get('later'))?.state).toBe('queued');
      await expect(restored.storage.get('first')).rejects.toThrow('Invalid stored input');
      await expect(restored.storage.save(original)).rejects.toThrow('Invalid stored input');
      expect((await restored.storage.get('independent'))?.state).toBe('confirmed');
    }
  );

  it('restores a saved unsent input, scopes accounts, and preserves admission order', async () => {
    const factory = new IDBFactory();
    const h = harness({ factory, paused: true });
    h.owner.enqueue(send('first'));
    h.owner.enqueue(send('second'));
    await when(
      h.owner,
      () =>
        h.owner.getSnapshot().length === 2 && h.owner.getSnapshot().every((row) => row.persisted)
    );
    await h.owner.dispose();
    const other = harness({ factory, accountId: 'another-account', paused: true });
    await other.owner.refresh();
    expect(other.owner.getSnapshot()).toEqual([]);
    const restored = harness({ factory });
    await restored.owner.resume();
    await when(restored.owner, () => restored.delivered.length === 2);
    expect(restored.delivered).toEqual(['first', 'second']);
    expect(restored.owner.getSnapshot().map((row) => row.id)).toEqual(['first', 'second']);
  });

  it('only retries a proven pre-handoff refusal and keeps the same identity', async () => {
    let capable = false;
    const h = harness({
      write: async (input) => {
        if (!capable) throw new SessionInputNotSentError('owner-needs-update');
        h.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    h.owner.enqueue(send());
    await when(h.owner, () => h.owner.getSnapshot()[0]?.error === 'owner-needs-update');
    expect((await h.storage.get('input-1'))?.state).toBe('failed');
    capable = true;
    h.owner.retry('input-1');
    await when(h.owner, () => h.delivered.length === 1);
    expect([...h.accepted.keys()]).toEqual(['input-1']);
    expect(h.delivered).toEqual(['input-1']);
    expect(h.diagnostics.map(({ event, state, stage }) => ({ event, state, stage }))).toEqual([
      { event: 'session_input.stalled', state: 'failed', stage: 'write' },
      { event: 'session_input.resolved', state: 'confirmed', stage: 'write' },
    ]);
  });

  it('never resurrects an accepted input removed from its owner history', async () => {
    const h = harness({
      write: async () => {
        throw new Error('ack-lost');
      },
      lookup: async (input) => ({ status: 'accepted', turnId: input.id, active: false }),
    });
    h.owner.enqueue(send());
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
    h.owner.retry('input-1');
    await when(h.owner, () => h.owner.getSnapshot().length === 0);
    expect(h.delivered).toEqual([]);
    expect(await h.storage.list()).toEqual([]);
  });

  it('a close joins abort-ignoring owner work and leaves a recoverable receipt query without executing', async () => {
    const entered = gate(),
      aborted = gate(),
      release = gate();
    const h = harness({
      write: async (input, signal) => {
        signal.addEventListener('abort', aborted.resolve, { once: true });
        entered.resolve();
        await release.promise;
        h.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    h.owner.enqueue(send());
    await entered.promise;
    let closed = false;
    const closing = h.owner.dispose().then(() => {
      closed = true;
    });
    await aborted.promise;
    expect(closed).toBe(false);
    expect(h.delivered).toEqual([]);
    release.resolve();
    await closing;
    const check = createSessionInputStorage('input-account', 'input-workspace', h.factory);
    expect((await check.get('input-1'))?.state).toBe('unknown');
    expect((await check.get('input-1'))?.send.entry.items).toEqual([
      { type: 'text', text: 'input-1' },
    ]);
    await check.close();
    expect(h.accepted.size).toBe(1);
    expect(h.delivered).toEqual([]);
  });

  it('cancel fences and joins the active source task, removes the local input and does not dispatch its late result', async () => {
    const entered = gate(),
      aborted = gate(),
      release = gate();
    const h = harness({
      write: async (input, signal) => {
        signal.addEventListener('abort', aborted.resolve, { once: true });
        entered.resolve();
        await release.promise;
        h.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    h.owner.enqueue(send());
    await entered.promise;
    const cancel = h.owner.cancel('input-1');
    await aborted.promise;
    expect(h.owner.getSnapshot()).toEqual([]);
    release.resolve();
    await cancel;
    expect(await h.storage.get('input-1')).toBeUndefined();
    expect(h.delivered).toEqual([]);
  });

  it('discards an unconfirmed edit without waiting for or interrupting a later delivery', async () => {
    const started = gate(),
      finish = gate();
    const interrupted: string[] = [];
    const { owner, storage, delivered } = harness({
      accountId: 'source-user',
      write: async (message, signal) => {
        started.resolve();
        await Promise.race([
          finish.promise,
          new Promise<void>((resolve) =>
            signal.addEventListener(
              'abort',
              () => {
                interrupted.push(message.id);
                resolve();
              },
              { once: true }
            )
          ),
        ]);
        return { status: 'accepted', turnId: message.id, active: true };
      },
    });
    const draft = send('original', {
      id: 'edit',
      queue: { userTurnId: 'original' },
      queueReplace: { cid: 'row' },
      delivery: { kind: 'queue' },
    });
    await owner.retainQueueEdit(draft, new AbortController().signal);
    owner.enqueue(send('independent'));
    await started.promise;
    await owner.cancel('edit');
    expect(interrupted).toEqual([]);
    expect(await storage.get('edit')).toBeUndefined();
    expect(owner.getSnapshot().map((row) => row.id)).toEqual(['independent']);
    finish.resolve();
    await when(owner, () => owner.getSnapshot()[0]?.inputState !== 'sending');
    expect(delivered).toEqual(['independent']);
  });

  it('keeps fencing this window when a cancellation fails before persisting its mark', async () => {
    // An exclusive session lease, like Web Locks: a drain that never finishes keeps it.
    let tail = Promise.resolve();
    let drainLeased: (() => void) | undefined;
    const lock = async <T>(_sessionId: SessionId, _signal: AbortSignal, work: () => Promise<T>) => {
      const prior = tail;
      const done = gate();
      tail = done.promise;
      await prior;
      drainLeased?.();
      try {
        return await work();
      } finally {
        done.resolve();
      }
    };
    const h = harness({ paused: true, lock });
    h.owner.enqueue(send());
    await when(h.owner, () => h.owner.getSnapshot()[0]?.persisted === true);
    const patch = h.storage.patch;
    h.storage.patch = async (id, value) => {
      if (value.canceled) throw new Error('Input storage is closed');
      return patch(id, value);
    };
    await expect(h.owner.cancelSessions(['input-session' as SessionId])).rejects.toThrow(
      'Input storage is closed'
    );
    expect(h.owner.getSnapshot()).toEqual([]);
    expect((await h.storage.get('input-1'))?.canceled).not.toBe(true);

    // Storage recovers; this window drains the session, skips the input and
    // releases the lease instead of relisting it forever.
    h.storage.patch = patch;
    const leased = new Promise<void>((resolve) => {
      drainLeased = resolve;
    });
    await h.owner.resume();
    await leased;
    drainLeased = undefined;
    await lock('input-session' as SessionId, new AbortController().signal, async () => {});
    expect(h.accepted.size).toBe(0);
    expect(h.delivered).toEqual([]);

    // The next cancellation marks and removes it.
    await h.owner.cancelSessions(['input-session' as SessionId]);
    expect(await h.storage.list()).toEqual([]);
  });

  it('refuses a stored input of an archived conversation instead of delivering it', async () => {
    const fixture = await workspaceHarness({
      paused: true,
      accept: async (entry, owner) => {
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    const first = fixture.makeRuntime();
    await acceptSessionUserTurn(first.runtime, fixture.sessionId, fixture.input.entry, {
      kind: 'dispatch',
    });
    await when(first.pending, () =>
      first.pending.getSnapshot().some((row) => row.id === fixture.input.id && row.persisted)
    );
    // Archived before any window delivered it; another window (or a reload) resumes.
    await fixture.repo.upsertDocMeta(getSessionRoomId(fixture.sessionId), { isArchived: true });
    const second = fixture.makeRuntime();
    const storage = createSessionInputStorage('input-account', fixture.input.workspaceId);
    // The refusal is persisted as a failed row; check it on each published change.
    const refused = new Promise<void>((resolve) => {
      const unsubscribe = second.pending.subscribe(() => {
        void storage.get(fixture.input.id).then((row) => {
          if (row?.state !== 'failed') return;
          unsubscribe();
          resolve();
        });
      });
    });
    await second.pending.resume();
    await refused;
    expect(await fixture.owner.history.count()).toBe(0);
    expect(fixture.delivered).toEqual([]);
    expect(
      (await fixture.repo.getDocMeta(getSessionRoomId(fixture.sessionId)))?.meta?.latestUserMsgId
    ).toBeUndefined();
  });

  it('cancels shared durable work even when the other window has not received its projection', async () => {
    const factory = new IDBFactory(),
      entered = gate(),
      release = gate(),
      canceled = gate();
    let tail = Promise.resolve();
    const lock = async <T>(_sessionId: SessionId, _signal: AbortSignal, work: () => Promise<T>) => {
      const prior = tail;
      const done = gate();
      tail = done.promise;
      await prior;
      try {
        return await work();
      } finally {
        done.resolve();
      }
    };
    const right = harness({ factory, lock, canceled: canceled.resolve });
    await right.owner.refresh();
    const left = harness({
      factory,
      lock,
      write: async (input) => {
        entered.resolve();
        await release.promise;
        left.accepted.set(input.id, structuredClone(input.entry));
        return { status: 'accepted', turnId: input.id, active: true };
      },
    });
    left.owner.enqueue(send());
    await entered.promise;
    expect(right.owner.getSnapshot()).toEqual([]);
    let done = false;
    const cancellation = right.owner.cancelSessions(['input-session' as SessionId]).then(() => {
      done = true;
    });
    await canceled.promise;
    expect(done).toBe(false);
    expect((await right.storage.get('input-1'))?.canceled).toBe(true);
    release.resolve();
    await cancellation;
    expect(await right.storage.list()).toEqual([]);
    expect(left.delivered).toEqual([]);
    expect(left.accepted.size).toBe(1);
  });

  it('never reoffers a guide after an interrupted offer, even though owner acceptance is confirmed', async () => {
    const factory = new IDBFactory(),
      entered = gate(),
      aborted = gate(),
      release = gate();
    const first = harness({
      factory,
      deliver: async (_input, signal) => {
        signal.addEventListener('abort', aborted.resolve, { once: true });
        entered.resolve();
        await release.promise;
      },
    });
    first.owner.enqueue(
      send('guide', { delivery: { kind: 'guide', expectedTurnId: 'assistant-1' } })
    );
    await entered.promise;
    expect((await first.storage.get('guide'))?.deliveryStarted).toBe(true);
    const closing = first.owner.dispose();
    await aborted.promise;
    release.resolve();
    await closing;
    const restored = harness({
      factory,
      lookup: async (input) => ({ status: 'accepted', turnId: input.id, active: true }),
    });
    await restored.owner.resume();
    await when(restored.owner, () => restored.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(restored.delivered).toEqual([]);
  });

  it('stores only prepared attachment references and refuses conflicting stored identities', async () => {
    const storage = createSessionInputStorage('input-account', 'input-workspace', new IDBFactory());
    const input = send('with-attachment', {
      attachments: [
        {
          id: 'image-1',
          kind: 'image',
          name: 'diagram.png',
          mimeType: 'image/png',
          lastModified: 0,
          source: new Blob(['private-bytes']),
          ready: { type: 'image', imageId: 'uploaded-image', mimeType: 'image/png', sizeBytes: 13 },
        },
      ],
    });
    const row = await storage.save(input);
    expect(row.send.attachments[0]).not.toHaveProperty('source');
    expect(row.send.attachments[0]?.ready).toMatchObject({ imageId: 'uploaded-image' });
    await expect(
      storage.save({
        ...input,
        entry: { ...input.entry, items: [{ type: 'text', text: 'different' }] },
      })
    ).rejects.toThrow('different content');
    expect((await storage.get(input.id))?.send.entry.items).toEqual([
      { type: 'text', text: input.id },
    ]);
    await storage.close();
  });

  it('persists interruptTurnId for recovered Roost inputs', async () => {
    const storage = createSessionInputStorage('input-account', 'input-workspace', new IDBFactory());
    await storage.save(
      send('interrupt', {
        delivery: { kind: 'dispatch', interruptTurnId: 'assistant-interrupt' },
      })
    );

    expect((await storage.get('interrupt'))?.send.delivery).toEqual({
      kind: 'dispatch',
      interruptTurnId: 'assistant-interrupt',
    });
    await storage.close();
  });

  it('keeps unsaved inputs visible across refresh and retries them in original admission order after storage recovers', async () => {
    const factory = new IDBFactory();
    const original = factory.open.bind(factory);
    let unavailable = true;
    vi.spyOn(factory, 'open').mockImplementation((name, version) => {
      if (unavailable) throw new Error('Synthetic storage unavailable');
      return original(name, version);
    });
    const h = harness({ factory });
    h.owner.enqueue(send('first'));
    h.owner.enqueue(send('second'));
    await when(
      h.owner,
      () => h.owner.getSnapshot().length === 2 && h.owner.getSnapshot().every((row) => row.error)
    );
    unavailable = false;
    await h.owner.refresh();
    expect(h.owner.getSnapshot().map((row) => row.id)).toEqual(['first', 'second']);
    expect(h.delivered).toEqual([]);
    h.owner.retry('first');
    await when(h.owner, () => h.delivered.length === 2);
    expect(h.delivered).toEqual(['first', 'second']);
    expect((await h.storage.list()).map((row) => row.id)).toEqual(['first', 'second']);
  });

  it('reopens input storage after an unexpected IDBDatabase close so session cancellation and writes keep working', async () => {
    const factory = new IDBFactory();
    const originalOpen = factory.open.bind(factory);
    const openedDbs: IDBDatabase[] = [];
    vi.spyOn(factory, 'open').mockImplementation((name, version) => {
      const req = originalOpen(name, version);
      req.addEventListener('success', () => {
        openedDbs.push(req.result);
      });
      return req;
    });

    const h = harness({ factory, paused: true });
    await h.storage.save(send('before-close'));
    expect(openedDbs).toHaveLength(1);

    // Case 1: browser closes the connection before `onclose` fires (sync InvalidStateError on transaction()).
    const firstDb = openedDbs[0]!;
    firstDb.close();
    await h.owner.cancelSessions(['input-session' as SessionId]);
    expect(await h.storage.list()).toEqual([]);
    expect(openedDbs).toHaveLength(2);

    // Late `onclose` from the superseded connection must not evict the healthy reopened handle.
    firstDb.onclose?.(new Event('close'));
    await h.storage.save(send('after-reopen'));
    expect(openedDbs).toHaveLength(2);

    // Case 2: browser delivers `onclose` proactively before the next operation.
    const secondDb = openedDbs[1]!;
    secondDb.close();
    secondDb.onclose?.(new Event('close'));
    expect((await h.storage.list()).map((row) => row.id)).toEqual(['after-reopen']);
    expect(openedDbs).toHaveLength(3);
  });

  it('bounds closing-connection retries under persistent InvalidStateError and recovers once storage stabilizes', async () => {
    const factory = new IDBFactory();
    const originalOpen = factory.open.bind(factory);
    let closeOnOpenRemaining = 2;
    vi.spyOn(factory, 'open').mockImplementation((name, version) => {
      const req = originalOpen(name, version);
      req.addEventListener('success', () => {
        if (closeOnOpenRemaining > 0) {
          closeOnOpenRemaining -= 1;
          req.result.close();
        }
      });
      return req;
    });

    const storage = createSessionInputStorage('input-account', 'input-workspace', factory);
    cleanup.push(() => storage.close());

    await expect(storage.list()).rejects.toMatchObject({ name: 'InvalidStateError' });
    // Failure must not stay cached: the next call opens a fresh healthy connection.
    await storage.save(send('after-transient-storm'));
    expect((await storage.list()).map((row) => row.id)).toEqual(['after-transient-storm']);
  });

  it('reports explicit close instead of a closing-connection error when close() races an in-flight open', async () => {
    const factory = new IDBFactory();
    const originalOpen = factory.open.bind(factory);
    const openReady = gate();
    let releaseOpen!: () => void;
    vi.spyOn(factory, 'open').mockImplementation((name, version) => {
      const req = originalOpen(name, version);
      const fakeReq = {
        result: undefined as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((event: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((event: Event) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        onblocked: null as ((event: Event) => void) | null,
      };
      req.onupgradeneeded = (event) => {
        fakeReq.result = req.result;
        fakeReq.onupgradeneeded?.(event);
      };
      req.onsuccess = (event) => {
        fakeReq.result = req.result;
        openReady.resolve();
        releaseOpen = () => fakeReq.onsuccess?.(event);
      };
      req.onerror = (event) => {
        fakeReq.error = req.error;
        fakeReq.onerror?.(event);
      };
      return fakeReq as unknown as IDBOpenDBRequest;
    });

    const storage = createSessionInputStorage('input-account', 'input-workspace', factory);
    const pendingList = storage.list();
    await openReady.promise;
    const closing = storage.close();
    releaseOpen();
    await closing;
    await expect(pendingList).rejects.toThrow('Input storage is closed');
  });

  it('admits a new conversation before store acquisition and records its human receipt before owner history', async () => {
    const entered = gate(),
      release = gate(),
      accepting = gate(),
      write = gate();
    const fixture = await workspaceHarness({
      newSession: true,
      beforeAcquire: async () => {
        entered.resolve();
        await release.promise;
      },
      accept: async (entry, owner) => {
        accepting.resolve();
        await write.promise;
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    const { input, sessionId, conversation, owner, repo } = fixture;
    const { runtime, pending } = fixture.makeRuntime();
    const creation = {
      id: sessionId,
      machineId: input.targetMachineId,
      historyBackend: 'roost',
      userId: 'source-user',
    } as SessionMeta;
    const admission = acceptSessionUserTurn(
      runtime,
      sessionId,
      input.entry,
      { kind: 'dispatch' },
      creation
    );
    expect(
      await Promise.race([admission.then(() => 'admitted'), entered.promise.then(() => 'blocked')])
    ).toBe('admitted');
    expect(pending.getSnapshot()).toMatchObject([{ id: input.id, entry: input.entry }]);
    expect((await repo.getDocMeta(getSessionRoomId(sessionId)))?.meta).toMatchObject(creation);
    await entered.promise;
    expect(conversation.mirror.getState().humanInputReceipts).toEqual({});
    expect(await owner.history.count()).toBe(0);
    release.resolve();
    await accepting.promise;
    expect(conversation.mirror.getState().humanInputReceipts).toEqual({
      [input.id]: { userId: 'source-user' },
    });
    expect(await owner.history.count()).toBe(0);
    write.resolve();
    await when(pending, () => pending.getSnapshot().length === 0);
    expect((await owner.history.readAll()).map((entry) => entry.id)).toEqual([input.id]);
    expect(fixture.delivered).toEqual([input.id]);
  });

  it('dispatching a new conversation held for attachment preparation leaves it to the queue instead of refusing an unwritten session', async () => {
    const fixture = await workspaceHarness({
      newSession: true,
      paused: true,
      accept: async () => {
        throw new Error('unused');
      },
    });
    const { input, sessionId, repo } = fixture;
    const { runtime, pending } = fixture.makeRuntime();
    const accepted = await acceptSessionUserTurn(
      runtime,
      sessionId,
      input.entry,
      { kind: 'dispatch' },
      {
        id: sessionId,
        machineId: input.targetMachineId,
        historyBackend: 'loro',
        userId: 'source-user',
      } as SessionMeta,
      undefined,
      [
        {
          id: 'attachment',
          kind: 'image',
          name: 'input.png',
          mimeType: 'image/png',
          lastModified: 0,
          source: new Blob(['image']),
        },
      ]
    );
    expect(accepted).toBe('pending');
    expect(await repo.getDocMeta(getSessionRoomId(sessionId))).toBeUndefined();
    const submission = createSessionSubmission({
      runtime,
      assertSessionCreateAllowed: () => {},
      // Like the management guard: a session without written metadata is refused.
      assertSessionEditable: async (id) => {
        if (!(await repo.getDocMeta(getSessionRoomId(id))))
          throw new Error('history machine unavailable');
      },
      recordWorkspaceActivity: () => {},
      publishSessionMeta: () => {},
      readSessionMeta: () => undefined,
      recordChat: () => {},
      onRpcDelivered: () => {},
    });
    await expect(submission.requestSessionDispatch(sessionId, input.id)).resolves.toBeUndefined();
    expect(pending.getSnapshot()).toMatchObject([{ id: input.id, sessionId }]);
    expect(fixture.delivered).toEqual([]);
  });

  it.each(['image', 'file'] as const)(
    'accepts already prepared %s content through the shared history input parser',
    async (kind) => {
      const fixture = await workspaceHarness({
        accept: async (entry, owner) => {
          await owner.commands.appendTurn(entry);
          return { status: 'accepted', turnId: entry.id, active: true };
        },
      });
      const { input, sessionId, owner } = fixture;
      const { runtime, pending } = fixture.makeRuntime();
      const ready: SessionInputBlock =
        kind === 'image'
          ? { type: 'image', imageId: 'prepared-image', mimeType: 'image/png', sizeBytes: 13 }
          : {
              type: 'file',
              transport: 'local',
              fileId: 'prepared-file',
              fileName: 'input.txt',
              mimeType: 'text/plain',
              sizeBytes: 13,
              machineId: input.targetMachineId!,
              sha256: 'a'.repeat(64),
              textPreview: true,
              uploadedAt: 1,
            };
      await acceptSessionUserTurn(
        runtime,
        sessionId,
        input.entry,
        { kind: 'dispatch' },
        undefined,
        undefined,
        [
          {
            id: 'attachment',
            kind,
            name: kind === 'image' ? 'input.png' : 'input.txt',
            mimeType: ready.mimeType,
            lastModified: 0,
            ready,
          },
        ]
      );
      await when(
        pending,
        () => pending.getSnapshot().length === 0 || Boolean(pending.getSnapshot()[0]?.error)
      );
      expect(pending.getSnapshot()).toEqual([]);
      const history = await owner.history.readAll();
      expect(history).toMatchObject([
        { id: input.id, inputConfig: { inputBlocks: [ready, { type: 'text', text: input.id }] } },
      ]);
      expect(history).toHaveLength(1);
      expect(history[0]?.items?.[0]).toMatchObject({ type: kind });
      expect(history[0]?.items?.[0]).not.toHaveProperty('text');
      expect(fixture.delivered).toEqual([input.id]);
    }
  );

  it('retries attachment preparation and then the same durable input after an owner refusal', async () => {
    let transferReady = false,
      ownerReady = false;
    const transferred: string[] = [];
    vi.spyOn(electron, 'isElectronRenderer').mockReturnValue(true);
    vi.spyOn(nativeAttachment, 'prepareElectronLocalAttachment').mockImplementation(
      async ({ attachment, machineId }) => {
        if (!transferReady) throw new Error('Synthetic local transfer unavailable');
        transferred.push(await attachment.source!.text());
        return {
          type: 'local_attachment',
          path: '/synthetic/input.txt',
          machineId,
          kind: attachment.kind,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.source!.size,
        };
      }
    );
    const fixture = await workspaceHarness({
      accept: async (entry, owner) => {
        if (!ownerReady) throw new SessionInputNotSentError('Synthetic owner refusal');
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    const { input, sessionId, owner } = fixture;
    const { runtime, pending } = fixture.makeRuntime();
    const storage = createSessionInputStorage('input-account', input.workspaceId);
    cleanup.push(() => storage.close());
    await initI18n('en');
    await acceptSessionUserTurn(
      runtime,
      sessionId,
      input.entry,
      { kind: 'dispatch' },
      undefined,
      undefined,
      [
        {
          id: 'attachment',
          kind: 'file',
          source: new Blob(['synthetic attachment']),
          name: 'input.txt',
          mimeType: 'text/plain',
          lastModified: 0,
        },
      ]
    );
    await when(pending, () => Boolean(pending.getSnapshot()[0]?.error));
    // A same-machine preparation failure names that step and keeps the host's reason.
    const prepareFailed =
      "Lody on this computer couldn't prepare this attachment (Synthetic local transfer unavailable). Make sure the local agent is running and up to date, then continue sending.";
    expect(pending.getSnapshot()).toMatchObject([
      { id: input.id, error: prepareFailed, attachments: [{ error: prepareFailed }] },
    ]);
    expect(await storage.list()).toEqual([]);
    expect(await owner.history.count()).toBe(0);

    transferReady = true;
    pending.retry(input.id);
    await when(pending, () => pending.getSnapshot()[0]?.error === 'Synthetic owner refusal');
    const frozen = await storage.get(input.id);
    expect(frozen).toMatchObject({
      id: input.id,
      state: 'failed',
      send: { attachments: [{ ready: { type: 'local_attachment', fileName: 'input.txt' } }] },
    });
    expect(frozen?.send.attachments[0]).not.toHaveProperty('source');
    expect(await owner.history.count()).toBe(0);
    expect(fixture.delivered).toEqual([]);

    ownerReady = true;
    pending.retry(input.id);
    await when(pending, () => pending.getSnapshot().length === 0);
    expect(await owner.history.readAll()).toEqual([frozen!.send.entry]);
    expect(fixture.delivered).toEqual([input.id]);
    expect(transferred).toEqual(['synthetic attachment']);
    expect(await storage.list()).toEqual([]);
  });

  it.each([false, true])(
    'holds a later control queue behind owner acceptance, including a stale second window: %s',
    async (twoWindows) => {
      const entered = gate(),
        release = gate(),
        leaseQueued = gate(),
        published = gate();
      const { input, sessionId, repo, owner, conversation, makeRuntime } = await workspaceHarness({
        accept: async (entry, historyOwner) => {
          entered.resolve();
          await release.promise;
          await historyOwner.commands.appendTurn(entry);
          return { status: 'accepted', turnId: entry.id, active: true };
        },
        leaseQueued: leaseQueued.resolve,
        queuePublished: published.resolve,
      });
      const a = makeRuntime(),
        b = twoWindows ? makeRuntime() : a;
      if (twoWindows) await b.pending.resume();
      await acceptSessionUserTurn(a.runtime, sessionId, input.entry, { kind: 'dispatch' });
      await entered.promise;
      expect(conversation.mirror.getState().humanInputReceipts).toEqual({
        [input.id]: { userId: 'source-user' },
      });
      if (twoWindows) expect(b.pending.getSnapshot()).toEqual([]);
      const later = send('second');
      await acceptSessionUserTurn(b.runtime, sessionId, later.entry, { kind: 'queue' }, undefined, {
        userTurnId: later.id,
        task: 'second',
        timestamp: later.entry.timestamp,
      });
      await leaseQueued.promise;
      expect(await owner.history.count()).toBe(0);
      expect(conversation.mirror.getState().mq ?? []).toEqual([]);
      if (!twoWindows)
        expect(b.pending.getSnapshot().map((row) => row.id)).toEqual(['first', 'second']);
      release.resolve();
      await published.promise;
      expect((await owner.history.readDirectory(0, 10)).map((row) => row.turnId)).toEqual([
        'first',
      ]);
      expect(conversation.mirror.getState().mq?.map((row) => row.userTurnId)).toEqual(['second']);
      expect(conversation.mirror.getState().humanInputReceipts).toEqual({
        first: { userId: 'source-user' },
        second: { userId: 'source-user' },
      });
      expect((await repo.getDocMeta(getSessionRoomId(sessionId)))?.meta).toMatchObject({
        latestUserMsgId: 'first',
      });
    }
  );
});

it('only exact or typed access-loss results start terminal workspace cleanup', () => {
  for (const [error, expected] of [
    [new Error('e2ee_device_revoked'), 'e2ee_device_revoked'],
    [
      new Error("Error invoking remote method 'e2ee.refresh': Error: e2ee_member_removed"),
      'e2ee_member_removed',
    ],
    // Any E2EE IPC method can carry main's credential-confirmed loss.
    [
      new Error("Error invoking remote method 'e2ee.prepareDispatch': Error: e2ee_member_removed"),
      'e2ee_member_removed',
    ],
    [
      new Error("Error invoking remote method 'e2ee:seal': Error: e2ee_device_revoked"),
      'e2ee_device_revoked',
    ],
    [
      new Error("Error invoking remote method 'e2ee.updateKeys': Error: e2ee_device_revoked"),
      'e2ee_device_revoked',
    ],
    [{ _tag: 'PersonalAccessLoss', code: 'e2ee_member_removed' }, 'e2ee_member_removed'],
    [{ _tag: 'PersonalHostError', code: 'revoked' }, 'e2ee_device_revoked'],
    // Other channels, prefixes and suffixes never match.
    [new Error("Error invoking remote method 'auth.getSession': Error: e2ee_member_removed"), null],
    [new Error("Error invoking remote method 'e2ee.': Error: e2ee_member_removed"), null],
    [new Error("Error invoking remote method 'e2ee.seal': Error: e2ee_member_removed_later"), null],
    [new Error("Error invoking remote method 'e2ee.seal x': Error: e2ee_device_revoked"), null],
    // Untrusted failures never authorize cleanup, even when they mention the code.
    [new Error('jwt verification failed: e2ee_device_revoked'), null],
    [Object.assign(new Error('network'), { code: 'e2ee_device_revoked' }), null],
    [{ _tag: 'PersonalAccessLoss', code: 'revoked' }, null],
    [{ code: 'e2ee_member_removed' }, null],
  ] as const)
    expect(e2eeAccessLoss(error)).toBe(expected);
});

it('member removal deletes only the stopped workspace input and replica namespaces', async () => {
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const scope = {
    accountId: 'input-account',
    workspaceId: 'input-workspace',
    windowId: 'window',
    genesisHash: '11'.repeat(32),
    signingPublicKey: '22'.repeat(32),
  };
  const otherScope = { ...scope, workspaceId: 'other-workspace' };
  const namespace = encryptedLocalNamespace(scope);
  const otherNamespace = encryptedLocalNamespace(otherScope);
  const otherWindow = encryptedLocalNamespace({ ...scope, windowId: 'other-window' });
  const removed = createSessionInputStorage('input-account', 'input-workspace', undefined, scope);
  const otherAccount = createSessionInputStorage('other-account', 'input-workspace', undefined, {
    ...scope,
    accountId: 'other-account',
  });
  const otherWorkspace = createSessionInputStorage(
    'input-account',
    'other-workspace',
    undefined,
    otherScope
  );
  cleanup.push(
    () => removed.close(),
    () => otherAccount.close(),
    () => otherWorkspace.close()
  );
  await removed.save(send('gone'));
  await otherAccount.save(send('other-account'));
  await otherWorkspace.save(send('other-workspace', { workspaceId: 'other-workspace' }));
  const gone = await createEagerSyncHighWaterStore(namespace, { now: () => 1 });
  const kept = await createEagerSyncHighWaterStore(otherNamespace, { now: () => 1 });
  gone.set('session' as SessionId, 100);
  kept.set('session' as SessionId, 200);
  await gone.flush();
  await kept.flush();
  gone.close();
  kept.close();
  const database = (name: string) =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('content');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  for (const ownedNamespace of [namespace, otherNamespace, otherWindow]) {
    for (const prefix of ['lody-loro-repo-db-', 'lody-loro-stream-cursors-']) {
      const db = await database(prefix + ownedNamespace);
      db.close();
    }
  }
  for (const ns of [encryptedLocalInstance(scope), encryptedLocalInstance(otherScope)]) {
    const cache = createRoostHistoryCache('same-session', ns);
    const turn = send(ns).entry;
    await cache.acceptPage(
      {
        startPosition: 0,
        totalCount: 1,
        rows: [createRoostDirectoryRow(0, turn)],
        hasMoreOlder: false,
        cursor: null,
      },
      [turn],
      1
    );
    expect(await cache.getHead()).toBeDefined();
    cache.dispose();
  }
  retainEncryptedWorkspaceCleanup(scope);
  vi.resetModules();
  const shortcutName = promptShortcutDatabaseName(scope.workspaceId, scope.accountId, scope);
  const plaintextName = promptShortcutDatabaseName(scope.workspaceId, scope.accountId);
  const otherShortcutName = promptShortcutDatabaseName(scope.workspaceId, scope.accountId, {
    ...scope,
    windowId: 'other-window',
  });
  const shortcut = await database(shortcutName);
  const ordinary = await database(plaintextName);
  ordinary.close();
  const otherShortcut = await database(otherShortcutName);
  otherShortcut.close();
  const { registerPromptShortcutDatabase } = await import('../src/lib/prompt-shortcut-storage');
  const unregister = registerPromptShortcutDatabase(shortcutName, async () => {
    shortcut.close();
  });
  try {
    await (await import('../src/lib/e2ee-member-removal')).resumeEncryptedWorkspaceCleanup(scope);
  } finally {
    unregister();
  }
  const shortcutNames = (await factory.databases()).map((row) => row.name);
  expect(shortcutNames).not.toContain(shortcutName);
  expect(shortcutNames).toContain(plaintextName);
  expect(shortcutNames).toContain(otherShortcutName);
  expect(plaintextName).toBe('lody-shortcut-data-input-workspace:input-account');
  expect((await factory.databases()).map((db) => db.name)).not.toContain(
    roostHistoryDatabase(encryptedLocalInstance(scope))
  );
  const retainedCache = createRoostHistoryCache('same-session', encryptedLocalInstance(otherScope));
  expect(await retainedCache.readTurn(encryptedLocalInstance(otherScope))).toMatchObject({
    role: 'user',
  });
  retainedCache.dispose();
  expect(await removed.list()).toEqual([]);
  expect((await otherAccount.list()).map((row) => row.id)).toEqual(['other-account']);
  expect((await otherWorkspace.list()).map((row) => row.id)).toEqual(['other-workspace']);
  const names = (await factory.databases()).map((row) => row.name);
  expect(names).not.toContain(`lody-loro-repo-db-${namespace}`);
  expect(names).not.toContain(`lody-loro-stream-cursors-${namespace}`);
  expect(names).toContain(`lody-loro-repo-db-${otherNamespace}`);
  expect(names).toContain(`lody-loro-repo-db-${otherWindow}`);
  const goneAgain = await createEagerSyncHighWaterStore(namespace, { now: () => 1 });
  const keptAgain = await createEagerSyncHighWaterStore(otherNamespace, { now: () => 1 });
  expect(goneAgain.get('session' as SessionId)).toBeUndefined();
  expect(keptAgain.get('session' as SessionId)).toBe(200);
  goneAgain.close();
  keptAgain.close();
});

it.each(['another-account-after-restart', 'new-device', 'new-device-other-window'] as const)(
  'an old removal receipt preserves the %s replica and pending input',
  async (replacement) => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const original = {
      accountId: 'input-account',
      workspaceId: 'input-workspace',
      windowId: 'window',
      genesisHash: '11'.repeat(32),
      signingPublicKey: '22'.repeat(32),
    };
    const current = {
      ...original,
      accountId: replacement.startsWith('new-device') ? original.accountId : 'other-account',
      signingPublicKey: '33'.repeat(32),
      windowId: replacement === 'new-device-other-window' ? 'other-window' : original.windowId,
    };
    retainEncryptedWorkspaceCleanup(original);
    vi.resetModules();
    const reopened = await import('../src/lib/e2ee-member-removal');
    if (replacement === 'another-account-after-restart')
      await reopened.resumeEncryptedWorkspaceCleanup(current);
    const identity = resolveWorkspaceRuntimeCacheIdentity(
      current.workspaceId,
      current.windowId,
      current
    );
    const originalRoostReplicaDb = encryptedRoostReplicaDbName(encryptedLocalInstance(original));
    const currentRoostReplicaDb = encryptedRoostReplicaDbName(encryptedLocalInstance(current));
    const plaintextRoostReplicaDb = `${ROOST_HISTORY_REPLICA_DB_PREFIX}${current.accountId}:${current.workspaceId}`;
    for (const name of [
      identity.repoDbName,
      identity.remoteCursorDbName,
      originalRoostReplicaDb,
      currentRoostReplicaDb,
      plaintextRoostReplicaDb,
    ]) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('content');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('content', 'readwrite');
      tx.objectStore('content').put('new unsynced snapshot', 'only-copy');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }
    const highWater = await createEagerSyncHighWaterStore(identity.namespace, { now: () => 1 });
    highWater.set('fresh-session' as SessionId, 123);
    await highWater.flush();
    highWater.close();
    const inputs = createSessionInputStorage(
      current.accountId,
      current.workspaceId,
      undefined,
      current
    );
    cleanup.push(() => inputs.close());
    await inputs.save(send('new-incarnation'));
    if (replacement === 'another-account-after-restart')
      await reopened.resumeEncryptedWorkspaceCleanup(original);
    else await reopened.removeEncryptedWorkspaceLocalData(original);
    const names = (await factory.databases()).map((row) => row.name);
    expect(names).not.toContain(originalRoostReplicaDb);
    expect(names).toContain(currentRoostReplicaDb);
    expect(names).toContain(plaintextRoostReplicaDb);
    expect(names).toContain(identity.repoDbName);
    expect(names).toContain(identity.remoteCursorDbName);
    for (const name of [identity.repoDbName, identity.remoteCursorDbName]) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(name, 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const request = db.transaction('content').objectStore('content').get('only-copy');
      const retained = await new Promise<unknown>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      expect(retained).toBe('new unsynced snapshot');
    }
    const retainedHighWater = await createEagerSyncHighWaterStore(identity.namespace, {
      now: () => 1,
    });
    expect(retainedHighWater.get('fresh-session' as SessionId)).toBe(123);
    retainedHighWater.close();
    expect((await inputs.list()).map((row) => row.id)).toEqual(['new-incarnation']);
  }
);

it('refuses encrypted Roost input admission before draft consumption when owner lacks e2eeRoostStreams', async () => {
  const harness = await workspaceHarness({
    accept: async (entry) => ({ status: 'accepted', turnId: entry.id, active: true }),
  });
  const signer = encryptedDispatchSigner();
  const { runtime } = harness.makeRuntime(signer);
  await harness.repo.upsertDocMeta(getMachineRoomId(harness.input.targetMachineId!), {
    protocolCapabilities: { ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
  });
  await expect(
    acceptSessionUserTurn(
      runtime,
      harness.input.sessionId,
      harness.input.entry,
      harness.input.delivery
    )
  ).rejects.toThrow(/encrypted Roost|Update Lody/i);
  expect(runtime.pendingSends?.getSnapshot()).toEqual([]);
});

describe('app-server volatile input owner', () => {
  const forbidBrowserStorage = () => {
    const boom = (name: string) => () => {
      throw new Error(`${name} must not be accessed in App Server mode`);
    };
    const forbiddenStorage = {
      getItem: boom('storage.getItem'),
      setItem: boom('storage.setItem'),
      removeItem: boom('storage.removeItem'),
      clear: boom('storage.clear'),
      key: boom('storage.key'),
      get length() {
        throw new Error('storage.length must not be accessed in App Server mode');
      },
    };
    vi.stubGlobal('indexedDB', {
      open: boom('indexedDB.open'),
      deleteDatabase: boom('indexedDB.deleteDatabase'),
      databases: boom('indexedDB.databases'),
    });
    vi.stubGlobal('localStorage', forbiddenStorage);
    vi.stubGlobal('sessionStorage', forbiddenStorage);
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new Error('BroadcastChannel must not be accessed in App Server mode');
        }
      }
    );
    vi.stubGlobal('navigator', {
      locks: {
        request: boom('navigator.locks.request'),
      },
    });
  };

  function appServerHarness(
    overrides: Partial<{
      maxPerSession: number;
      listPending: (sessionId: SessionId) => Promise<readonly AppServerPendingInput[]>;
      submit: (input: PendingSessionSend, signal: AbortSignal) => Promise<AppServerInputReceipt>;
      lookupReceipt: (
        sessionId: SessionId,
        inputId: string,
        signal: AbortSignal
      ) => Promise<AppServerInputReceipt>;
      abandonInput: (sessionId: SessionId, inputId: string) => Promise<void>;
      isVisible: (
        sessionId: SessionId,
        inputId: string,
        delivery: PendingSessionSend['delivery'],
        signal: AbortSignal
      ) => Promise<boolean>;
      paused: boolean;
    }> = {}
  ) {
    forbidBrowserStorage();
    const resources = createSessionSendResources({
      acquire: async () => {
        throw new Error('No session store needed in App Server input owner tests');
      },
      releaseRef: () => {},
    });
    const submit = vi.fn(
      overrides.submit ?? (async (): Promise<AppServerInputReceipt> => 'accepted')
    );
    const lookupReceipt = vi.fn(
      overrides.lookupReceipt ?? (async (): Promise<AppServerInputReceipt> => 'unknown')
    );
    const abandonInput = vi.fn(overrides.abandonInput ?? (async () => {}));
    const listPending = vi.fn(
      overrides.listPending ?? (async (): Promise<readonly AppServerPendingInput[]> => [])
    );
    const isVisible = vi.fn(overrides.isVisible ?? (async () => false));
    const ports = createAppServerInputPorts({
      resources,
      accountId: 'input-account',
      workspaceId: 'input-workspace',
      maxPerSession: overrides.maxPerSession,
      listPending,
      submit,
      lookupReceipt,
      abandonInput,
      isVisible,
      paused: overrides.paused,
      unknownMessage: () => 'Original send has no confirmed server outcome',
    });
    const owner = createAcceptedSessionInputs(ports);
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });
    return { ports, owner, submit, lookupReceipt, abandonInput, listPending, isVisible, resources };
  }

  it('maps every canonical Receipt variant exhaustively', () => {
    expect(mapAppServerReceipt('i1', 'unknown')).toEqual({ status: 'unobserved' });
    expect(mapAppServerReceipt('i1', 'accepted')).toEqual({
      status: 'accepted',
      turnId: 'i1',
      active: true,
    });
    expect(mapAppServerReceipt('i1', 'savedInOrder')).toEqual({
      status: 'accepted',
      turnId: 'i1',
      active: true,
    });
    expect(mapAppServerReceipt('i1', 'taken')).toEqual({
      status: 'accepted',
      turnId: 'i1',
      active: true,
    });
    expect(mapAppServerReceipt('i1', 'rejected')).toEqual({
      status: 'accepted',
      turnId: 'i1',
      active: false,
    });
    expect(mapAppServerReceipt('i1', 'abandoned')).toEqual({
      status: 'accepted',
      turnId: 'i1',
      active: false,
    });
  });

  it('submits atomically in one call with dispatchHandled=true and zero browser storage access', async () => {
    let visible = false;
    const h = appServerHarness({
      submit: async () => 'taken',
      isVisible: async () => visible,
    });
    expect(h.ports.prepareIntent).toBeUndefined();

    const input = send('atomic-1');
    const writeReceipt = await h.ports.write(
      { ...input, id: 'direct-write-check' },
      new AbortController().signal
    );
    expect(writeReceipt).toEqual({
      status: 'accepted',
      turnId: 'direct-write-check',
      active: true,
      dispatchHandled: true,
    });
    h.submit.mockClear();

    h.owner.enqueue(input);
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit.mock.calls[0]?.[0]?.id).toBe('atomic-1');
    expect(h.lookupReceipt).not.toHaveBeenCalled();

    visible = true;
    await h.owner.acknowledgeLanded(['atomic-1']);
    expect(h.owner.getSnapshot()).toEqual([]);
    expect(await h.ports.storage.list()).toEqual([]);
  });

  it.each(['taken', 'savedInOrder'] as const)(
    'reconciles lost submit reply via lookupReceipt(%s) with same inputId without resubmitting',
    async (resolvedReceipt) => {
      let currentReceipt: AppServerInputReceipt = 'unknown';
      let visible = false;
      const h = appServerHarness({
        submit: async () => {
          throw new Error('Transport disconnected');
        },
        lookupReceipt: async () => currentReceipt,
        isVisible: async () => visible,
      });

      const input = send(`lost-${resolvedReceipt}`);
      h.owner.enqueue(input);
      await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
      expect(h.submit).toHaveBeenCalledTimes(1);
      expect(h.submit.mock.calls[0]?.[0]?.id).toBe(input.id);

      currentReceipt = resolvedReceipt;
      visible = true;
      await h.owner.resume();
      await when(h.owner, () => h.owner.getSnapshot().length === 0);

      expect(h.lookupReceipt).toHaveBeenCalledWith(input.sessionId, input.id, expect.anything());
      expect(h.submit).toHaveBeenCalledTimes(1);
      expect(await h.ports.storage.list()).toEqual([]);
    }
  );

  it('keeps lost submit reply unknown and never auto-resubmits when lookupReceipt returns unknown', async () => {
    const h = appServerHarness({
      submit: async () => {
        throw new Error('Request timed out');
      },
      lookupReceipt: async () => 'unknown',
    });

    const input = send('unknown-1');
    h.owner.enqueue(input);
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
    expect(h.submit).toHaveBeenCalledTimes(1);

    h.owner.retry(input.id);
    await when(h.owner, () => h.lookupReceipt.mock.calls.length >= 1);
    await h.owner.resume();
    await when(h.owner, () => h.lookupReceipt.mock.calls.length >= 2);

    expect(h.lookupReceipt).toHaveBeenCalledWith(input.sessionId, input.id, expect.anything());
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.owner.getSnapshot()).toHaveLength(1);
    expect(h.owner.getSnapshot()[0]?.id).toBe(input.id);
    expect(h.owner.getSnapshot()[0]?.inputState).toBe('unknown');
  });

  it('clears echo without resubmitting when lookupReceipt returns rejected or abandoned', async () => {
    for (const terminal of ['rejected', 'abandoned'] as const) {
      let receipt: AppServerInputReceipt = 'unknown';
      const h = appServerHarness({
        submit: async () => {
          throw new Error('Connection lost');
        },
        lookupReceipt: async () => receipt,
      });

      const input = send(`terminal-${terminal}`);
      h.owner.enqueue(input);
      await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');
      receipt = terminal;
      await h.owner.resume();
      await when(h.owner, () => h.owner.getSnapshot().length === 0);

      expect(h.submit).toHaveBeenCalledTimes(1);
      expect(await h.ports.storage.list()).toEqual([]);
    }
  });

  it('allows explicit retry with the same inputId only after proven SessionInputNotSentError', async () => {
    let attempt = 0;
    const h = appServerHarness({
      submit: async () => {
        attempt += 1;
        if (attempt === 1) throw new SessionInputNotSentError('Target unavailable before send');
        return 'savedInOrder';
      },
    });

    const input = send('not-sent-1');
    h.owner.enqueue(input);
    await when(
      h.owner,
      () =>
        h.owner.getSnapshot()[0]?.error === 'Target unavailable before send' &&
        h.owner.getSnapshot()[0]?.inputState === 'failed'
    );
    expect(h.submit).toHaveBeenCalledTimes(1);

    h.owner.retry(input.id);
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(h.submit).toHaveBeenCalledTimes(2);
    expect(h.submit.mock.calls[1]?.[0]?.id).toBe(input.id);
  });

  it('calls abandonInput on cancel and clears local echo, retaining barrier if abandon fails', async () => {
    const h = appServerHarness({
      submit: async () => {
        throw new Error('Reply lost');
      },
    });
    const input = send('cancel-me');
    h.owner.enqueue(input);
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'unknown');

    await h.owner.cancel(input.id);
    expect(h.abandonInput).toHaveBeenCalledTimes(1);
    expect(h.abandonInput).toHaveBeenCalledWith(input.sessionId, input.id);
    expect(h.owner.getSnapshot()).toEqual([]);
    expect(await h.ports.storage.list()).toEqual([]);

    const failing = appServerHarness({
      submit: async () => {
        throw new Error('Reply lost');
      },
      abandonInput: async () => {
        throw new Error('Server unreachable');
      },
    });
    const blocked = send('abandon-fails');
    failing.owner.enqueue(blocked);
    await when(failing.owner, () => failing.owner.getSnapshot()[0]?.inputState === 'unknown');
    await expect(failing.owner.cancel(blocked.id)).rejects.toThrow('Server unreachable');
    expect((await failing.ports.storage.get(blocked.id))?.canceled).toBe(false);
  });

  it('hydrates server-reported pending items on reconnect without IndexedDB or auto-resubmit', async () => {
    const sessionId = 'reconnect-session' as SessionId;
    const h = appServerHarness({
      paused: true,
      listPending: async (sid) =>
        sid === sessionId
          ? [
              { inputId: 'srv-1', sessionId, state: 'inFlight', recordedAtMs: 1_700_000_000_000 },
              {
                inputId: 'srv-2',
                sessionId,
                state: 'unconfirmed',
                recordedAtMs: 1_700_000_001_000,
              },
            ]
          : [],
      lookupReceipt: async (_sid, inputId) => (inputId === 'srv-1' ? 'savedInOrder' : 'unknown'),
      isVisible: async (_sid, inputId) => inputId === 'srv-1',
    });

    const hydrated = await h.ports.storage.hydrate(sessionId);
    expect(hydrated.map((row) => [row.id, row.state])).toEqual([
      ['srv-1', 'unknown'],
      ['srv-2', 'unknown'],
    ]);
    expect(h.listPending).toHaveBeenCalledWith(sessionId);

    await h.owner.resume();
    await when(
      h.owner,
      () =>
        h.owner.getSnapshot().length === 1 &&
        h.owner.getSnapshot()[0]?.id === 'srv-2' &&
        h.owner.getSnapshot()[0]?.inputState === 'unknown' &&
        h.owner.getSnapshot()[0]?.error === 'Original send has no confirmed server outcome'
    );

    expect(h.submit).not.toHaveBeenCalled();
    expect(h.lookupReceipt).toHaveBeenCalledWith(sessionId, 'srv-1', expect.anything());
    expect(h.lookupReceipt).toHaveBeenCalledWith(sessionId, 'srv-2', expect.anything());
  });

  it('bounds volatile echoes per session without persisting to browser storage', async () => {
    forbidBrowserStorage();
    const store = createMemoryInputEchoStore({
      accountId: 'input-account',
      workspaceId: 'input-workspace',
      maxPerSession: 2,
      listPending: async () => [],
    });
    cleanup.push(() => store.close());

    await store.save(send('cap-1'));
    await store.save(send('cap-2'));
    await expect(store.save(send('cap-3'))).rejects.toThrow(/capacity/i);

    await store.patch('cap-1', { state: 'confirmed' });
    await store.save(send('cap-3'));
    expect((await store.list()).map((row) => row.id)).toEqual(['cap-2', 'cap-3']);
  });
});

describe('canonical workspace input transport wiring', () => {
  afterEach(() => {
    setCanonicalWorkspaceTransportProvider(null);
  });

  function makeCanonicalRuntime(opts?: {
    sessionMeta?: Record<string, unknown> | null;
    deleted?: boolean;
    mq?: Array<{ userTurnId?: string; paused?: boolean }>;
    historyIds?: string[];
  }) {
    const requestSessionCancel = vi.fn(async () => ({ success: true }));
    const upsertDocMeta = vi.fn(async () => {});
    const setState = vi.fn();
    const enqueueSessionMessage = vi.fn(async () => {});
    const appendSessionTurn = vi.fn(async () => {});
    const mq = opts?.mq ?? [];
    const historyIds = new Set(opts?.historyIds ?? []);
    const sessionMeta =
      opts?.sessionMeta === null
        ? undefined
        : {
            id: 'input-session',
            machineId: 'target-machine',
            historyBackend: 'roost',
            ...opts?.sessionMeta,
          };
    const runtime = {
      workspaceId: 'input-workspace',
      contentMode: 'plaintext' as const,
      repo: {
        getDocMeta: async (roomId: string) => {
          if (roomId === getSessionRoomId('input-session' as SessionId)) {
            if (opts?.deleted) return { deleted: true, meta: sessionMeta };
            return sessionMeta ? { meta: sessionMeta } : undefined;
          }
          if (roomId === getMachineRoomId('target-machine')) {
            return { meta: { id: 'target-machine' } };
          }
          return undefined;
        },
      },
      writer: {
        upsertDocMeta,
        enqueueSessionMessage,
        appendSessionTurn,
        updateSessionMessage: vi.fn(async () => {}),
      },
      sendResources: createSessionSendResources({
        acquire: async () =>
          ({
            getState: () => ({ mq }),
            setState,
            history: {
              indexOf: (id: string) => (historyIds.has(id) ? 0 : -1),
              turn: (idx: number) => (idx >= 0 ? { id: 'visible' } : undefined),
            },
          }) as never,
        releaseRef: () => {},
      }),
      requestSessionDispatchTurn: vi.fn(async () => null),
      requestSessionSteer: vi.fn(async () => null),
      requestSessionCancel,
    };
    return {
      runtime,
      requestSessionCancel,
      upsertDocMeta,
      setState,
      enqueueSessionMessage,
      appendSessionTurn,
      mq,
      historyIds,
    };
  }

  it('routes Send, Queue (with attachment), Steer (with attachment), and InterruptAndSend canonically with zero IndexedDB/BroadcastChannel/locks', async () => {
    const idbOpen = vi.fn(() => {
      throw new Error('IndexedDB must not be touched');
    });
    const bcCtor = vi.fn(() => {
      throw new Error('BroadcastChannel must not be touched');
    });
    const lockReq = vi.fn(() => {
      throw new Error('navigator.locks must not be touched');
    });
    const idbDatabases = vi.fn(async () => []);
    vi.stubGlobal('indexedDB', { open: idbOpen, databases: idbDatabases });
    vi.stubGlobal('BroadcastChannel', bcCtor);
    vi.stubGlobal('navigator', { locks: { request: lockReq } });

    const callOrder: string[] = [];
    const staged: unknown[] = [];
    const submitted: unknown[] = [];
    const canceled: unknown[] = [];
    const transport: CanonicalWorkspaceInputTransport = {
      submit: vi.fn(async (params) => {
        callOrder.push(`submit:${params.inputId}:${params.mode}`);
        submitted.push(params);
        return params.mode === 'queue' ? 'savedInOrder' : 'accepted';
      }),
      lookupReceipt: vi.fn(async () => 'unknown'),
      stopTurn: vi.fn(async () => 'applied'),
      stageAttachments: vi.fn(async (params) => {
        callOrder.push(`stage:${params.inputId}:${params.mode}`);
        staged.push(params);
      }),
      cancelAttachmentStaging: vi.fn(async (sessionId, inputId) => {
        canceled.push({ sessionId, inputId });
        return true;
      }),
    };
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: (wsId) => (wsId === 'input-workspace' ? transport : null),
    });

    const rt = makeCanonicalRuntime();
    const pending = createWorkspacePendingSends({
      runtime: rt.runtime as never,
      accountId: 'source-user',
      workspaceId: 'input-workspace',
      token: () => null,
      localMachineId: () => null,
    });
    cleanup.push(() => pending.dispose());

    // 1. Plain send (dispatch) via acceptSessionUserTurn
    const sendEntry = send('c-send', {
      entry: {
        ...send('c-send').entry,
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          prompt: 'hello with expanded quote',
          inputBlocks: [
            {
              type: 'text',
              text: 'hello with expanded quote',
              spans: [{ kind: 'message_quote', start: 0, end: 5, value: 'q1', label: 'Quote' }],
            } as never,
          ],
        },
      },
    });
    await acceptSessionUserTurn(
      { ...rt.runtime, pendingSends: pending } as unknown as WorkspaceRuntime,
      sendEntry.sessionId,
      sendEntry.entry,
      { kind: 'dispatch' }
    );

    // 2. Steer WITH unprepared attachment (must stage BEFORE submit, no cloud auth failure)
    const steerFile = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'text/plain' });
    const steerEntry = send('c-steer', {
      delivery: { kind: 'guide', expectedTurnId: 'turn-live' },
      attachments: [
        {
          id: 'att-1',
          kind: 'file',
          source: steerFile,
          name: 'notes/steer.txt',
          mimeType: 'text/plain',
          lastModified: 0,
        },
      ],
    });
    await acceptSessionUserTurn(
      { ...rt.runtime, pendingSends: pending } as unknown as WorkspaceRuntime,
      steerEntry.sessionId,
      steerEntry.entry,
      { kind: 'guide', expectedTurnId: 'turn-live' },
      undefined,
      undefined,
      steerEntry.attachments
    );

    // 3. Queue WITH unprepared attachment
    const queueFile = new Blob([new Uint8Array([9, 8])], { type: 'image/png' });
    const queueEntry = send('c-queue', {
      delivery: { kind: 'queue' },
      attachments: [
        {
          id: 'att-2',
          kind: 'image',
          source: queueFile,
          name: 'pic.png',
          mimeType: 'image/png',
          lastModified: 0,
        },
      ],
    });
    await acceptSessionUserTurn(
      { ...rt.runtime, pendingSends: pending } as unknown as WorkspaceRuntime,
      queueEntry.sessionId,
      queueEntry.entry,
      { kind: 'queue' },
      undefined,
      { userTurnId: 'c-queue', task: 'queued task' },
      queueEntry.attachments
    );

    // 4. InterruptAndSend
    const interruptEntry = send('c-int');
    await acceptSessionUserTurn(
      { ...rt.runtime, pendingSends: pending } as unknown as WorkspaceRuntime,
      interruptEntry.sessionId,
      interruptEntry.entry,
      { kind: 'dispatch', interruptTurnId: 'turn-old' }
    );

    // Make all submitted inputs visible in history / mq.
    rt.historyIds.add('c-send');
    rt.historyIds.add('c-steer');
    rt.mq.push({ userTurnId: 'c-queue' });
    rt.historyIds.add('c-int');

    await vi.waitFor(() => {
      expect(submitted).toHaveLength(4);
    });

    expect(callOrder).toEqual([
      'submit:c-send:send',
      'stage:c-steer:steer',
      'submit:c-steer:steer',
      'stage:c-queue:queue',
      'submit:c-queue:queue',
      'submit:c-int:interruptAndSend',
    ]);
    // Expanded prompt sent as-is without duplicating quote spans.
    expect(submitted[0]).toMatchObject({
      inputId: 'c-send',
      mode: 'send',
      text: 'hello with expanded quote',
    });
    expect(submitted[0]).not.toHaveProperty('quotes');
    expect(submitted[1]).toMatchObject({
      inputId: 'c-steer',
      mode: 'steer',
      expectedTurnId: 'turn-live',
      attachments: [{ kind: 'file', fileName: 'steer.txt', mimeType: 'text/plain', sizeBytes: 4 }],
    });
    expect(submitted[2]).toMatchObject({
      inputId: 'c-queue',
      mode: 'queue',
      attachments: [{ kind: 'image', fileName: 'pic.png', mimeType: 'image/png', sizeBytes: 2 }],
    });
    expect(submitted[3]).toMatchObject({
      inputId: 'c-int',
      mode: 'interruptAndSend',
      expectedTurnId: 'turn-old',
    });
    expect(staged).toHaveLength(2);
    expect(rt.enqueueSessionMessage).not.toHaveBeenCalled();
    expect(rt.appendSessionTurn).not.toHaveBeenCalled();
    expect(idbOpen).not.toHaveBeenCalled();
    expect(bcCtor).not.toHaveBeenCalled();
    expect(lockReq).not.toHaveBeenCalled();
  });

  it('routes cancelSessionTurn(stop) to canonical turn/stop without mutating mq or lastCanceledTurn', async () => {
    const stopTurn = vi.fn(async () => 'applied' as const);
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: vi.fn(async () => 'accepted' as const),
        lookupReceipt: vi.fn(async () => 'unknown' as const),
        stopTurn,
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging: vi.fn(async () => false),
      }),
    });

    const rt = makeCanonicalRuntime({ mq: [{ userTurnId: 'q1', paused: false }] });
    await cancelSessionTurn(rt.runtime as never, 'input-session' as SessionId, 'turn-running', {
      mode: 'stop',
    });

    expect(stopTurn).toHaveBeenCalledWith('input-session', 'turn-running');
    expect(rt.requestSessionCancel).not.toHaveBeenCalled();
    expect(rt.setState).not.toHaveBeenCalled();
    expect(rt.upsertDocMeta).not.toHaveBeenCalled();
    expect(rt.mq[0]?.paused).toBe(false);
  });

  it('sends the regular cancel request when a cloud stop cancelled nothing', async () => {
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async () => 'accepted' as const),
        lookupReceipt: vi.fn(async () => 'unknown' as const),
        stopTurn: vi.fn(async () => 'stale' as const),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging: vi.fn(async () => false),
      }),
    });

    const rt = makeCanonicalRuntime();
    await cancelSessionTurn(rt.runtime as never, 'input-session' as SessionId, 'turn-running', {
      mode: 'stop',
      machineId: 'machine-1' as never,
    });

    expect(rt.requestSessionCancel.mock.calls[0]?.slice(0, 3)).toEqual([
      'machine-1',
      'input-session',
      'turn-running',
    ]);
  });

  it('throws when cloud stop is stale and the fallback cancel RPC does not confirm cancellation', async () => {
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async () => 'accepted' as const),
        lookupReceipt: vi.fn(async () => 'unknown' as const),
        stopTurn: vi.fn(async () => 'stale' as const),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging: vi.fn(async () => false),
      }),
    });

    const rt = makeCanonicalRuntime();
    rt.requestSessionCancel.mockResolvedValueOnce({ success: false });
    await expect(
      cancelSessionTurn(rt.runtime as never, 'input-session' as SessionId, 'turn-stale', {
        mode: 'stop',
        machineId: 'machine-1' as never,
      })
    ).rejects.toThrow(/stop|cancel/i);
    expect(rt.requestSessionCancel).toHaveBeenCalledTimes(1);
  });

  it('never auto-resubmits on unknown submit outcome, allows retry after stage failure, and cancels staging on abandon', async () => {
    let stageShouldFail = true;
    const cancelAttachmentStaging = vi.fn(async () => true);
    const submit = vi.fn(async () => 'unknown' as const);
    const lookupReceipt = vi.fn(async () => 'unknown' as const);
    const stageAttachments = vi.fn(async () => {
      if (stageShouldFail) throw new Error('staging network blip');
    });
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit,
        lookupReceipt,
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments,
        cancelAttachmentStaging,
      }),
    });

    const rt = makeCanonicalRuntime();
    const pending = createWorkspacePendingSends({
      runtime: rt.runtime as never,
      accountId: 'source-user',
      workspaceId: 'input-workspace',
      token: () => null,
      localMachineId: () => null,
    });
    cleanup.push(() => pending.dispose());

    const withFile = send('c-retry', {
      attachments: [
        {
          id: 'att-r',
          kind: 'file',
          source: new Blob([new Uint8Array([1, 2])], { type: 'application/octet-stream' }),
          name: 'retry.bin',
          mimeType: 'application/octet-stream',
          lastModified: 0,
        },
      ],
    });
    pending.enqueue(withFile);
    await vi.waitFor(() => {
      expect(pending.getSnapshot()[0]?.error).toContain('staging network blip');
    });
    expect(submit).not.toHaveBeenCalled();

    // Retry after staging recovers: proceeds to submit, gets 'unknown', never resubmits.
    stageShouldFail = false;
    pending.retry('c-retry');
    await vi.waitFor(() => {
      expect(pending.getSnapshot()[0]?.inputState).toBe('unknown');
    });
    expect(submit).toHaveBeenCalledTimes(1);

    pending.retry('c-retry');
    await vi.waitFor(() => {
      expect(lookupReceipt).toHaveBeenCalledWith('input-session', 'c-retry', expect.anything());
    });
    expect(submit).toHaveBeenCalledTimes(1);

    // Abandoning calls cancelAttachmentStaging.
    await pending.cancel('c-retry');
    expect(cancelAttachmentStaging).toHaveBeenCalledWith('input-session', 'c-retry');
  });

  it('fails closed on deleted session before staging or submitting', async () => {
    const stageAttachments = vi.fn(async () => {});
    const submit = vi.fn(async () => 'accepted' as const);
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit,
        lookupReceipt: vi.fn(async () => 'unknown' as const),
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments,
        cancelAttachmentStaging: vi.fn(async () => false),
      }),
    });

    const rt = makeCanonicalRuntime({ deleted: true });
    const pending = createWorkspacePendingSends({
      runtime: rt.runtime as never,
      accountId: 'source-user',
      workspaceId: 'input-workspace',
      token: () => null,
      localMachineId: () => null,
    });
    cleanup.push(() => pending.dispose());

    pending.enqueue(
      send('c-del', {
        attachments: [
          {
            id: 'att-d',
            kind: 'file',
            source: new Blob([new Uint8Array([1])], { type: 'application/octet-stream' }),
            name: 'd.bin',
            mimeType: 'application/octet-stream',
            lastModified: 0,
          },
        ],
      })
    );
    await vi.waitFor(() => {
      expect(pending.getSnapshot()[0]?.error).toBeTruthy();
    });
    expect(stageAttachments).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('Phase 3C legacy IndexedDB outbox drain & reconciliation', () => {
  afterEach(() => {
    setCanonicalWorkspaceTransportProvider(null);
  });

  function makeLegacyHarness(opts: {
    factory: IDBFactory;
    accountId?: string;
    workspaceId?: string;
    localIdentity?: {
      accountId: string;
      workspaceId: string;
      genesisHash: string;
      signingPublicKey: string;
    };
    submit?: (send: PendingSessionSend, signal: AbortSignal) => Promise<AppServerInputReceipt>;
    lookupReceipt?: (
      sessionId: SessionId,
      inputId: string,
      signal: AbortSignal
    ) => Promise<AppServerInputReceipt>;
    abandonInput?: (sessionId: SessionId, inputId: string) => Promise<void>;
    isVisible?: (
      sessionId: SessionId,
      inputId: string,
      delivery: PendingSessionSend['delivery'],
      signal: AbortSignal
    ) => Promise<boolean>;
    paused?: boolean;
  }) {
    const accountId = opts.accountId ?? 'input-account';
    const workspaceId = opts.workspaceId ?? 'input-workspace';
    const diagnostics: (SessionInputDiagnostic & { event: string })[] = [];
    const submit = vi.fn(opts.submit ?? (async (): Promise<AppServerInputReceipt> => 'accepted'));
    const lookupReceipt = vi.fn(
      opts.lookupReceipt ?? (async (): Promise<AppServerInputReceipt> => 'unknown')
    );
    const abandonInput = vi.fn(opts.abandonInput ?? (async () => {}));
    const isVisible = vi.fn(opts.isVisible ?? (async () => false));
    const resources = createSessionSendResources({
      acquire: async () => {
        throw new Error('No session store needed in legacy drain tests');
      },
      releaseRef: () => {},
    });
    const diagnose: NonNullable<Parameters<typeof createAppServerInputPorts>[0]['diagnose']> = (
      _level,
      event,
      details
    ) => {
      diagnostics.push({ event, ...details });
    };
    const drainController = new AbortController();
    let drainResult: ReturnType<typeof drainLegacySessionInputs> | undefined;
    const ports = createAppServerInputPorts({
      resources,
      accountId,
      workspaceId,
      paused: opts.paused,
      listPending: async () => [],
      submit,
      lookupReceipt,
      abandonInput,
      isVisible,
      diagnose,
      unknownMessage: () => 'Original send has no confirmed server outcome',
      beforeFirstList: async (storage) => {
        if (!drainResult) {
          drainResult = drainLegacySessionInputs({
            accountId,
            workspaceId,
            localIdentity: opts.localIdentity,
            idbFactory: opts.factory,
            storage,
            lookupReceipt,
            isVisible,
            diagnose,
            unknownMessage: () => 'Original send has no confirmed server outcome',
            signal: drainController.signal,
          });
        }
        await drainResult;
      },
      onLegacyRowRemove: (id) =>
        deleteLegacySessionInputRow(accountId, workspaceId, id, opts.factory, opts.localIdentity),
    });
    const owner = createAcceptedSessionInputs(ports);
    cleanup.push(async () => {
      drainController.abort();
      await owner.dispose();
      await resources.dispose();
    });
    return {
      ports,
      owner,
      submit,
      lookupReceipt,
      abandonInput,
      isVisible,
      diagnostics,
      getDrainResult: async () => {
        await owner.refresh();
        return drainResult ? await drainResult : undefined;
      },
    };
  }

  async function seedRawLegacyCorruptRow(
    factory: IDBFactory,
    accountId: string,
    workspaceId: string,
    id: string
  ) {
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(SESSION_INPUT_DATABASE, 1);
      req.onerror = () => reject(req.error ?? new Error('open failed'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['inputs'], 'readwrite');
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error('abort'));
        };
        tx.objectStore('inputs').put({
          version: 1,
          accountId,
          workspaceId,
          id,
          sequence: 99,
          send: { id, sessionId: 'input-session', corrupt: true },
          state: 'queued',
          canceled: false,
          deliveryStarted: false,
        });
      };
    });
  }

  it('fast-paths absent legacy IDB without calling open or creating an empty database', async () => {
    const openSpy = vi.fn(() => {
      throw new Error('open must not be called when databases() does not list legacy DB');
    });
    const fakeFactory = {
      databases: vi.fn(async () => []),
      open: openSpy,
    } as unknown as IDBFactory;

    const h = makeLegacyHarness({ factory: fakeFactory });
    const result = await h.getDrainResult();
    expect(result?.databaseAbsent).toBe(true);
    expect(result?.inspected).toBe(0);
    expect(fakeFactory.databases).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();

    // Also verify fallback when `databases()` is unavailable: aborts initial upgrade, creates no DB.
    const noDatabasesFactory = new IDBFactory();
    Object.defineProperty(noDatabasesFactory, 'databases', { value: undefined });
    const h2 = makeLegacyHarness({ factory: noDatabasesFactory });
    const r2 = await h2.getDrainResult();
    expect(r2?.databaseAbsent).toBe(true);
    expect(r2?.inspected).toBe(0);
    const checkFactory = new IDBFactory();
    expect((await checkFactory.databases()).map((d) => d.name)).toEqual([]);
    const listAfter = await IDBFactory.prototype.databases.call(noDatabasesFactory);
    expect(listAfter.map((d) => d.name)).not.toContain(SESSION_INPUT_DATABASE);
  });

  it('performs zero IDB writes for empty legacy scope and normal canonical sends', async () => {
    const factory = new IDBFactory();
    // Seed a row in a DIFFERENT workspace so DB exists, but target scope has 0 rows.
    const other = createSessionInputStorage('input-account', 'other-workspace', factory);
    await other.save(send('other-row', { workspaceId: 'other-workspace' }));
    await other.close();

    const originalOpen = factory.open.bind(factory);
    const txModes: IDBTransactionMode[] = [];
    vi.spyOn(factory, 'open').mockImplementation((...args) => {
      const req = originalOpen(...args);
      req.addEventListener('success', () => {
        const db = req.result;
        const origTx = db.transaction.bind(db);
        db.transaction = ((
          storeNames: string | Iterable<string>,
          mode?: IDBTransactionMode,
          options?: IDBTransactionOptions
        ) => {
          txModes.push(mode ?? 'readonly');
          return origTx(storeNames, mode, options);
        }) as typeof db.transaction;
      });
      return req;
    });

    const h = makeLegacyHarness({ factory });
    const result = await h.getDrainResult();
    expect(result).toMatchObject({ inspected: 0, databaseAbsent: false, failed: false });

    // Normal canonical send performs zero IDB transactions.
    txModes.length = 0;
    h.owner.enqueue(send('normal-canonical'));
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(txModes).toEqual([]);
  });

  it('preserves queued legacy row across crash before server acceptance, then delivers once and cleans up IDB', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('input-account', 'input-workspace', factory);
    await legacy.save(send('queued-crash'));
    await legacy.close();

    // Run 1: lookupReceipt is unknown; submit throws before server accepts.
    const run1 = makeLegacyHarness({
      factory,
      lookupReceipt: async () => 'unknown',
      submit: async () => {
        throw new Error('Crash before server acceptance');
      },
    });
    const r1 = await run1.getDrainResult();
    expect(r1?.queuedIds).toEqual(['queued-crash']);
    await run1.owner.resume();
    await when(run1.owner, () => run1.owner.getSnapshot()[0]?.inputState === 'unknown');
    expect(run1.submit).toHaveBeenCalledTimes(1);
    await run1.owner.dispose();

    // Verify legacy row is STILL in IDB as queued, deliveryStarted: false after crash.
    const verifyMid = createSessionInputStorage('input-account', 'input-workspace', factory);
    const midRow = await verifyMid.get('queued-crash');
    expect(midRow?.state).toBe('queued');
    expect(midRow?.deliveryStarted).toBe(false);
    await verifyMid.close();

    // Run 2: lookupReceipt is still unknown; submit succeeds with 'accepted'.
    const run2 = makeLegacyHarness({
      factory,
      lookupReceipt: async () => 'unknown',
      submit: async () => 'accepted',
    });
    const r2 = await run2.getDrainResult();
    expect(r2?.queuedIds).toEqual(['queued-crash']);
    await run2.owner.resume();
    await when(run2.owner, () => run2.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(run2.submit).toHaveBeenCalledTimes(1);

    // Row MUST be deleted from legacy IDB once server accepted it.
    const verifyEnd = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect(await verifyEnd.get('queued-crash')).toBeUndefined();
    await verifyEnd.close();
  });

  it('never auto-resubmits unknown or deliveryStarted legacy rows, retains in IDB until canceled, and calls abandonInput on cancel', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('input-account', 'input-workspace', factory);
    await legacy.save(send('legacy-unknown'));
    await legacy.patch('legacy-unknown', { state: 'unknown', error: 'Prior timeout' });
    await legacy.save(send('legacy-started'));
    await legacy.patch('legacy-started', { state: 'queued', deliveryStarted: true });
    await legacy.close();

    const h = makeLegacyHarness({
      factory,
      lookupReceipt: async () => 'unknown',
    });
    const result = await h.getDrainResult();
    expect(result?.unknownIds).toEqual(['legacy-unknown', 'legacy-started']);
    expect(result?.removedIds).toEqual([]);

    await h.owner.resume();
    await when(
      h.owner,
      () =>
        h.owner.getSnapshot().length === 2 &&
        h.owner.getSnapshot().every((row) => row.inputState === 'unknown')
    );
    expect(h.owner.getSnapshot().find((r) => r.id === 'legacy-unknown')?.error).toBe(
      'Prior timeout'
    );
    expect(h.submit).not.toHaveBeenCalled();

    // Retry only re-checks lookupReceipt; still never auto-resubmits.
    h.owner.retry('legacy-unknown');
    await vi.waitFor(() => {
      expect(h.lookupReceipt.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
    expect(h.submit).not.toHaveBeenCalled();

    // Still persisted in legacy IDB while unresolved.
    const checkBefore = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect((await checkBefore.list()).map((r) => r.id)).toEqual([
      'legacy-unknown',
      'legacy-started',
    ]);
    await checkBefore.close();

    // Canceling calls abandonInput and deletes from legacy IDB.
    await h.owner.cancel('legacy-unknown');
    expect(h.abandonInput).toHaveBeenCalledWith('input-session', 'legacy-unknown');
    const checkAfter = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect((await checkAfter.list()).map((r) => r.id)).toEqual(['legacy-started']);
    await checkAfter.close();

    // If abandonInput fails, row remains in BOTH echo store and legacy IDB.
    h.abandonInput.mockRejectedValueOnce(new Error('Server unreachable'));
    await expect(h.owner.cancel('legacy-started')).rejects.toThrow('Server unreachable');
    const checkFail = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect((await checkFail.list()).map((r) => r.id)).toEqual(['legacy-started']);
    await checkFail.close();
  });

  it('drains accepted, rejected, abandoned, and canceled legacy rows without resubmitting', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('input-account', 'input-workspace', factory);
    await legacy.save(send('legacy-canceled'));
    await legacy.patch('legacy-canceled', { canceled: true });
    await legacy.save(send('legacy-accepted'));
    await legacy.patch('legacy-accepted', { state: 'unknown' });
    await legacy.save(send('legacy-accepted-visible'));
    await legacy.patch('legacy-accepted-visible', { state: 'unknown' });
    await legacy.save(send('legacy-rejected'));
    await legacy.patch('legacy-rejected', { state: 'unknown' });
    await legacy.save(send('legacy-abandoned'));
    await legacy.patch('legacy-abandoned', { state: 'unknown' });
    await legacy.save(send('legacy-confirmed-visible'));
    await legacy.patch('legacy-confirmed-visible', { state: 'confirmed' });
    await legacy.close();

    const h = makeLegacyHarness({
      factory,
      lookupReceipt: async (_sid, id) => {
        if (id === 'legacy-accepted' || id === 'legacy-accepted-visible') return 'accepted';
        if (id === 'legacy-rejected') return 'rejected';
        if (id === 'legacy-abandoned') return 'abandoned';
        return 'unknown';
      },
      isVisible: async (_sid, id) =>
        id === 'legacy-accepted-visible' || id === 'legacy-confirmed-visible',
    });

    const result = await h.getDrainResult();
    expect(result?.removedIds.sort()).toEqual([
      'legacy-abandoned',
      'legacy-accepted',
      'legacy-accepted-visible',
      'legacy-canceled',
      'legacy-confirmed-visible',
      'legacy-rejected',
    ]);
    expect(result?.confirmedIds).toEqual(['legacy-accepted']);
    expect(h.submit).not.toHaveBeenCalled();

    // Legacy IDB is completely drained.
    const check = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect(await check.list()).toEqual([]);
    await check.close();
  });

  it('hydrates failed legacy rows as retryable and deletes from IDB after retry succeeds', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('input-account', 'input-workspace', factory);
    await legacy.save(send('legacy-failed'));
    await legacy.patch('legacy-failed', { state: 'failed', error: 'Prior refusal' });
    await legacy.close();

    const h = makeLegacyHarness({
      factory,
      submit: async () => 'accepted',
    });
    const result = await h.getDrainResult();
    expect(result?.failedIds).toEqual(['legacy-failed']);
    expect(h.submit).not.toHaveBeenCalled();

    // Still in IDB before user retries.
    const checkBefore = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect((await checkBefore.get('legacy-failed'))?.state).toBe('failed');
    await checkBefore.close();

    h.owner.retry('legacy-failed');
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(h.submit).toHaveBeenCalledTimes(1);

    const checkAfter = createSessionInputStorage('input-account', 'input-workspace', factory);
    expect(await checkAfter.get('legacy-failed')).toBeUndefined();
    await checkAfter.close();
  });

  it('skips corrupt legacy rows without sending or deleting and continues processing valid rows', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('input-account', 'input-workspace', factory);
    await legacy.save(send('legacy-valid'));
    await legacy.close();
    await seedRawLegacyCorruptRow(factory, 'input-account', 'input-workspace', 'legacy-corrupt');

    const h = makeLegacyHarness({
      factory,
      lookupReceipt: async () => 'unknown',
      submit: async () => 'accepted',
    });
    const result = await h.getDrainResult();
    expect(result?.invalidCount).toBe(1);
    expect(result?.queuedIds).toEqual(['legacy-valid']);
    expect(h.diagnostics.some((d) => d.inputId === 'legacy-corrupt')).toBe(true);

    await h.owner.resume();
    await when(h.owner, () => h.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit.mock.calls[0]?.[0]?.id).toBe('legacy-valid');
  });

  it('respects E2EE localIdentity scoping and never cross-reads plaintext vs encrypted DBs', async () => {
    const factory = new IDBFactory();
    const identityA = {
      accountId: 'acc-a',
      workspaceId: 'ws-a',
      genesisHash: '11'.repeat(32),
      signingPublicKey: '22'.repeat(32),
    };
    const identityB = {
      accountId: 'acc-a',
      workspaceId: 'ws-a',
      genesisHash: '33'.repeat(32),
      signingPublicKey: '44'.repeat(32),
    };
    expect(() => resolveLegacySessionInputDatabase('other-acc', 'ws-a', identityA)).toThrow(
      'e2ee_local_identity_mismatch'
    );

    const plaintext = createSessionInputStorage('acc-a', 'ws-a', factory);
    await plaintext.save(send('plain-row', { workspaceId: 'ws-a' }));
    await plaintext.close();

    const encryptedA = createSessionInputStorage('acc-a', 'ws-a', factory, identityA);
    await encryptedA.save(send('enc-a-row', { workspaceId: 'ws-a' }));
    await encryptedA.close();

    // Reading encryptedB sees neither plaintext nor encryptedA.
    const hB = makeLegacyHarness({
      factory,
      accountId: 'acc-a',
      workspaceId: 'ws-a',
      localIdentity: identityB,
    });
    expect(await hB.getDrainResult()).toMatchObject({ databaseAbsent: true, inspected: 0 });

    // Reading encryptedA sees only enc-a-row.
    const hA = makeLegacyHarness({
      factory,
      accountId: 'acc-a',
      workspaceId: 'ws-a',
      localIdentity: identityA,
      lookupReceipt: async () => 'unknown',
      submit: async () => 'accepted',
    });
    const rA = await hA.getDrainResult();
    expect(rA?.queuedIds).toEqual(['enc-a-row']);
    await hA.owner.resume();
    await when(hA.owner, () => hA.owner.getSnapshot()[0]?.inputState === 'confirmed');
    expect(hA.submit).toHaveBeenCalledTimes(1);
    expect(hA.submit.mock.calls[0]?.[0]?.id).toBe('enc-a-row');

    // Plaintext row remains untouched.
    const checkPlain = createSessionInputStorage('acc-a', 'ws-a', factory);
    expect((await checkPlain.list()).map((r) => r.id)).toEqual(['plain-row']);
    await checkPlain.close();
  });

  it('wires legacy drain into createWorkspaceAcceptedInputs in canonical mode', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('source-user', 'input-workspace', factory);
    await legacy.save(send('ws-queued'));
    await legacy.save(send('ws-unknown'));
    await legacy.patch('ws-unknown', { state: 'unknown' });
    await legacy.close();

    const submit = vi.fn(
      async (_params: { inputId: string }): Promise<AppServerInputReceipt> => 'accepted'
    );
    const lookupReceipt = vi.fn(async () => 'unknown' as const);
    const cancelAttachmentStaging = vi.fn(async () => true);
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit,
        lookupReceipt,
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging,
      }),
    });

    const resources = createSessionSendResources({
      acquire: async () =>
        ({
          getState: () => ({ mq: [] }),
          setState: () => {},
          history: { indexOf: () => -1, turn: () => undefined },
        }) as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        workspaceId: 'input-workspace',
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? { meta: { id: 'target-machine' } }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'input-workspace',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    await vi.waitFor(() => {
      const snap = owner.getSnapshot();
      expect(snap.find((r) => r.id === 'ws-queued')?.inputState).toBe('confirmed');
      expect(snap.find((r) => r.id === 'ws-unknown')?.inputState).toBe('unknown');
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]?.inputId).toBe('ws-queued');

    const checkMid = createSessionInputStorage('source-user', 'input-workspace', factory);
    expect((await checkMid.list()).map((r) => r.id)).toEqual(['ws-unknown']);
    await checkMid.close();

    await owner.cancel('ws-unknown');
    expect(cancelAttachmentStaging).toHaveBeenCalledWith('input-session', 'ws-unknown');
    const checkEnd = createSessionInputStorage('source-user', 'input-workspace', factory);
    expect(await checkEnd.list()).toEqual([]);
    await checkEnd.close();
  });

  it('wires Phase 3C abandonInput (retaining legacy IDB on failure), retryInput without resubmitting, and allowlisted submit runConfig', async () => {
    const factory = new IDBFactory();
    const legacy = createSessionInputStorage('source-user', 'input-workspace', factory);
    await legacy.save(send('p3c-unknown'));
    await legacy.patch('p3c-unknown', { state: 'unknown', deliveryStarted: true });
    await legacy.close();

    const submitted: unknown[] = [];
    const submit = vi.fn(async (params: { inputId: string }): Promise<AppServerInputReceipt> => {
      submitted.push(params);
      return 'accepted';
    });
    const lookupReceipt = vi.fn(async (): Promise<AppServerInputReceipt> => 'unknown');
    const retryInput = vi.fn(async (params: { sessionId: string; inputId: string }) => ({
      key: {
        target: {
          workspaceId: 'input-workspace',
          sessionId: params.sessionId,
          machineId: 'target-machine',
        },
        inputId: params.inputId,
      },
      receipt: 'unknown' as const,
      retried: true,
    }));
    const abandonInput = vi.fn(
      async (params: { sessionId: string; inputId: string; acknowledgeRemoteMayRun: boolean }) => {
        if (params.inputId === 'p3c-unknown' && abandonInput.mock.calls.length === 1) {
          throw new Error('abandon failed');
        }
        return {
          key: {
            target: {
              workspaceId: 'input-workspace',
              sessionId: params.sessionId,
              machineId: 'target-machine',
            },
            inputId: params.inputId,
          },
          abandoned: true,
          receipt: 'abandoned' as const,
        };
      }
    );
    const cancelAttachmentStaging = vi.fn(async () => true);

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit,
        lookupReceipt,
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging,
        retryInput,
        abandonInput,
      }),
    });

    const resources = createSessionSendResources({
      acquire: async () =>
        ({
          getState: () => ({ mq: [] }),
          setState: () => {},
          history: { indexOf: () => -1, turn: () => undefined },
        }) as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        workspaceId: 'input-workspace',
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? { meta: { id: 'target-machine' } }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'input-workspace',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((r) => r.id === 'p3c-unknown')?.inputState).toBe('unknown');
    });
    expect(submit).toHaveBeenCalledTimes(0);

    // Explicit retry on unknown calls retryInput + lookupReceipt, NEVER submit.
    owner.retry('p3c-unknown');
    await vi.waitFor(() => {
      expect(retryInput).toHaveBeenCalledWith({
        sessionId: 'input-session',
        inputId: 'p3c-unknown',
      });
    });
    expect(submit).toHaveBeenCalledTimes(0);

    // Failing abandonInput retains both echo row and legacy IDB entry.
    await expect(owner.cancel('p3c-unknown')).rejects.toThrow('abandon failed');
    expect(abandonInput).toHaveBeenCalledWith({
      sessionId: 'input-session',
      inputId: 'p3c-unknown',
      acknowledgeRemoteMayRun: true,
    });
    const midStorage = createSessionInputStorage('source-user', 'input-workspace', factory);
    expect((await midStorage.list()).map((r) => r.id)).toEqual(['p3c-unknown']);
    await midStorage.close();

    // Succeeding abandonInput clears echo row, legacy IDB row, and staging.
    await owner.cancel('p3c-unknown');
    expect(cancelAttachmentStaging).toHaveBeenCalledWith('input-session', 'p3c-unknown');
    const endStorage = createSessionInputStorage('source-user', 'input-workspace', factory);
    expect(await endStorage.list()).toEqual([]);
    await endStorage.close();

    // New submit forwards strictly allowlisted runConfig fields only.
    const raw = send('p3c-config');
    owner.enqueue({
      ...raw,
      entry: {
        ...raw.entry,
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          agentConfigId: 'cfg-1',
          agentRoleId: 'role-1',
          agentRoleRevision: 2,
          agentRoleSnapshot: { shouldBeStripped: true },
          modeId: 'plan',
          modelId: 'm-fast',
          configOptionValues: { effort: 'high', stream: true, ignored: 42 },
          mcpServerIds: ['mcp-a', 'mcp-a', 'mcp-b'],
          memory: { providerId: 'mem-p', memoryId: 'mem-1' },
          cwd: '/secret',
          command: 'rm -rf /',
        } as never,
      },
    });
    await vi.waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect((submitted[0] as { runConfig?: unknown }).runConfig).toEqual({
      agentConfigId: 'cfg-1',
      agentRoleId: 'role-1',
      agentRoleRevision: 2,
      modeId: 'plan',
      modelId: 'm-fast',
      configOptionValues: { effort: 'high', stream: true },
      mcpServerIds: ['mcp-a', 'mcp-b'],
      memory: { providerId: 'mem-p', memoryId: 'mem-1' },
    });
  });

  it('plaintext cloud hybrid routes Send/Steer/Queue/InterruptAndSend and raw-source attachments to canonical input/submit while keeping ready-only attachments on legacy Roost', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });

    const canonicalSubmitted: Array<{
      inputId: string;
      mode: string;
      expectedTurnId?: string;
      attachmentCount?: number;
    }> = [];
    const canonicalStaged: string[] = [];
    const legacyAccepted: string[] = [];

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async (params) => {
          canonicalSubmitted.push({
            inputId: params.inputId,
            mode: params.mode,
            ...(params.expectedTurnId ? { expectedTurnId: params.expectedTurnId } : {}),
            ...(params.attachments?.length ? { attachmentCount: params.attachments.length } : {}),
          });
          return 'accepted';
        }),
        lookupReceipt: vi.fn(async () => 'accepted'),
        stopTurn: vi.fn(async () => 'applied'),
        stageAttachments: vi.fn(async (params) => {
          canonicalStaged.push(params.inputId);
          return {
            received: params.attachments.map((a) => a.sizeBytes),
            verified: params.attachments.map((a) => a.sizeBytes),
            ready: true,
            submitted: false,
          };
        }),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'target-machine',
          accept: async (entry: { id: string }) => {
            legacyAccepted.push(entry.id);
            return { status: 'accepted' as const, turnId: entry.id, active: true };
          },
          acceptAndDispatch: async (entry: { id: string }) => {
            legacyAccepted.push(entry.id);
            return { status: 'accepted' as const, turnId: entry.id, active: true };
          },
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });

    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? {
                    meta: {
                      id: 'target-machine',
                      protocolCapabilities: {
                        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                      },
                    },
                  }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'jx7plaincloud',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    // 1. Direct text send goes through canonical input/submit.
    owner.enqueue(send('cloud-direct-send', { workspaceId: 'jx7plaincloud' }));
    // 2. Direct steer goes through canonical input/submit.
    owner.enqueue(
      send('cloud-direct-steer', {
        workspaceId: 'jx7plaincloud',
        delivery: { kind: 'guide', expectedTurnId: 'turn-running' },
      })
    );
    // 2b. Interrupt-and-send goes through canonical input/submit.
    owner.enqueue(
      send('cloud-interrupt-send', {
        workspaceId: 'jx7plaincloud',
        delivery: { kind: 'dispatch', interruptTurnId: 'turn-running' },
      })
    );
    // 2c. Queue submit goes through canonical input/submit.
    owner.enqueue(
      send('cloud-queue-send', {
        workspaceId: 'jx7plaincloud',
        delivery: { kind: 'queue' },
        queue: { userTurnId: 'cloud-queue-send', task: 'queued' },
      })
    );
    // 3. Ready-only attachment (no source Blob) stays on legacy Roost inputAcceptance.
    owner.enqueue(
      send('cloud-attachment-send', {
        workspaceId: 'jx7plaincloud',
        attachments: [
          {
            id: 'att-1',
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            lastModified: 1,
            ready: {
              type: 'image',
              imageId: 'prepared-image',
              mimeType: 'image/png',
              sizeBytes: 12,
            },
          } as never,
        ],
      })
    );
    // 4. Raw-source attachments on Send, Steer, and Queue stage + submit via canonical transport.
    const rawBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'text/plain' });
    const rawAttachment = (id: string) => [
      {
        id,
        kind: 'file' as const,
        name: 'note.txt',
        mimeType: 'text/plain',
        lastModified: 1,
        source: rawBlob,
      },
    ];
    owner.enqueue(
      send('cloud-raw-att-send', {
        workspaceId: 'jx7plaincloud',
        attachments: rawAttachment('att-send') as never,
      })
    );
    owner.enqueue(
      send('cloud-raw-att-steer', {
        workspaceId: 'jx7plaincloud',
        delivery: { kind: 'guide', expectedTurnId: 'turn-running' },
        attachments: rawAttachment('att-steer') as never,
      })
    );
    owner.enqueue(
      send('cloud-raw-att-queue', {
        workspaceId: 'jx7plaincloud',
        delivery: { kind: 'queue' },
        queue: { userTurnId: 'cloud-raw-att-queue', task: 'queued file' },
        attachments: rawAttachment('att-queue') as never,
      })
    );

    await vi.waitFor(() => {
      expect(canonicalSubmitted).toHaveLength(7);
      expect(legacyAccepted).toEqual(['cloud-attachment-send']);
    });
    expect(canonicalStaged).toEqual([
      'cloud-raw-att-send',
      'cloud-raw-att-steer',
      'cloud-raw-att-queue',
    ]);
    expect(canonicalSubmitted).toEqual([
      { inputId: 'cloud-direct-send', mode: 'send' },
      { inputId: 'cloud-direct-steer', mode: 'steer', expectedTurnId: 'turn-running' },
      { inputId: 'cloud-interrupt-send', mode: 'interruptAndSend', expectedTurnId: 'turn-running' },
      { inputId: 'cloud-queue-send', mode: 'queue' },
      { inputId: 'cloud-raw-att-send', mode: 'send', attachmentCount: 1 },
      {
        inputId: 'cloud-raw-att-steer',
        mode: 'steer',
        expectedTurnId: 'turn-running',
        attachmentCount: 1,
      },
      { inputId: 'cloud-raw-att-queue', mode: 'queue', attachmentCount: 1 },
    ]);
  });

  it('persists cloud canonical inputs and raw attachment bytes across reopen and drops blobs on confirm/cancel', async () => {
    const factory = new IDBFactory();
    const first = createCloudCanonicalInputStorage('acct-cloud', 'ws-cloud', factory);
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const input = send('cloud-durable-att', {
      workspaceId: 'ws-cloud',
      attachments: [
        {
          id: 'att-1',
          kind: 'file',
          name: 'report.bin',
          mimeType: 'application/octet-stream',
          lastModified: 1234,
          source: new Blob([bytes], { type: 'application/octet-stream' }),
        },
      ] as never,
    });
    await first.save(input);
    await first.close();

    const reopened = createCloudCanonicalInputStorage('acct-cloud', 'ws-cloud', factory);
    const loaded = await reopened.get('cloud-durable-att');
    expect(loaded).toBeDefined();
    expect(loaded!.send.attachments[0]?.name).toBe('report.bin');
    const restoredBytes = new Uint8Array(await loaded!.send.attachments[0]!.source!.arrayBuffer());
    expect([...restoredBytes]).toEqual([1, 2, 3, 4, 5]);

    await expect(
      reopened.save({
        ...input,
        entry: { ...input.entry, items: [{ type: 'text', text: 'changed' }] },
      })
    ).rejects.toThrow('different content');

    await reopened.patch('cloud-durable-att', { state: 'confirmed' });
    const confirmed = await reopened.get('cloud-durable-att');
    expect(confirmed?.state).toBe('confirmed');
    expect(confirmed?.send.attachments[0]?.source).toBeUndefined();
    await reopened.close();
  });

  it('classifies transient canonical errors separately from explicit refusals', () => {
    expect(isTransientCanonicalSendError(Object.assign(new Error('busy'), { code: 'busy' }))).toBe(
      true
    );
    expect(
      isTransientCanonicalSendError(Object.assign(new Error('closed'), { code: 'closed' }))
    ).toBe(true);
    expect(isTransientCanonicalSendError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isExplicitCanonicalRefusal(Object.assign(new Error('busy'), { code: 'busy' }))).toBe(
      false
    );

    const denied = Object.assign(new Error('workspace entitlement does not allow send'), {
      code: 'unauthorized',
    });
    expect(isExplicitCanonicalRefusal(denied)).toBe(true);
    expect(isTransientCanonicalSendError(denied)).toBe(false);
    expect(
      isExplicitCanonicalRefusal(Object.assign(new Error('bad'), { code: 'invalidRequest' }))
    ).toBe(true);
    // Numeric JSON-RPC codes (e.g. raw BridgeRpcClientError) must classify identically.
    expect(isTransientCanonicalSendError(Object.assign(new Error('busy'), { code: -32001 }))).toBe(
      true
    );
    expect(
      isTransientCanonicalSendError(Object.assign(new Error('timeout'), { code: -32003 }))
    ).toBe(true);
    expect(
      isTransientCanonicalSendError(Object.assign(new Error('unavailable'), { code: -32005 }))
    ).toBe(true);
    expect(
      isTransientCanonicalSendError(
        Object.assign(new Error('unsupported'), { code: -32005, data: { code: 'unsupported' } })
      )
    ).toBe(false);
    expect(
      isExplicitCanonicalRefusal(
        Object.assign(new Error('unsupported'), { code: -32005, data: { code: 'unsupported' } })
      )
    ).toBe(true);
    expect(
      isExplicitCanonicalRefusal(Object.assign(new Error('forbidden'), { code: -32002 }))
    ).toBe(true);
    expect(
      isExplicitCanonicalRefusal(Object.assign(new Error('unauthorized'), { code: -32006 }))
    ).toBe(true);
  });

  it('auto-retries transient -32001 cloud sends receipt-first with the same inputId and stops on explicit refusal', async () => {
    const factory = new IDBFactory();
    const resources = createSessionSendResources({
      acquire: async () =>
        ({
          getState: () => ({ mq: [] }),
          history: { indexOf: () => -1, turn: () => undefined },
          dispose: () => {},
        }) as never,
      releaseRef: () => {},
    });
    const runtime = {
      contentMode: 'plaintext' as const,
      sendResources: resources,
      repo: {
        getDocMeta: async () => ({
          meta: { historyBackend: 'roost', machineId: 'target-machine', isArchived: false },
        }),
      },
    } as never;
    const calls: string[] = [];
    let failFirst = true;
    const transport: CanonicalWorkspaceInputTransport = {
      cloudDirectOnly: true,
      submit: async (params) => {
        calls.push(`submit:${params.inputId}`);
        if (params.inputId === 'auto-retry-transient' && failFirst) {
          failFirst = false;
          throw Object.assign(new Error('entitlement unreachable'), { code: -32001 });
        }
        if (params.inputId === 'auto-retry-refused') {
          throw Object.assign(new Error('workspace entitlement does not allow send'), {
            code: 'unauthorized',
          });
        }
        if (params.inputId === 'server-rejected') return 'rejected';
        return 'accepted';
      },
      lookupReceipt: async (_sid, inputId) => {
        calls.push(`lookup:${inputId}`);
        return 'unknown';
      },
      stopTurn: async () => 'applied',
      stageAttachments: async () => undefined,
      cancelAttachmentStaging: async () => false,
    };
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => transport,
    } as never);
    const owner = createWorkspaceAcceptedInputs({
      runtime,
      accountId: 'source-user',
      workspaceId: 'ws-retry',
      idbFactory: factory,
      visible: async () => true,
    });
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      owner.enqueue(send('auto-retry-transient', { workspaceId: 'ws-retry' }));
      for (let i = 0; i < 40 && !calls.includes('submit:auto-retry-transient'); i++) {
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(calls).toEqual(['submit:auto-retry-transient']);

      await vi.advanceTimersByTimeAsync(1_100);
      for (
        let i = 0;
        i < 40 && calls.filter((c) => c === 'submit:auto-retry-transient').length < 2;
        i++
      ) {
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(calls).toEqual([
        'submit:auto-retry-transient',
        'lookup:auto-retry-transient',
        'submit:auto-retry-transient',
      ]);

      calls.length = 0;
      owner.enqueue(send('auto-retry-refused', { workspaceId: 'ws-retry' }));
      for (
        let i = 0;
        i < 40 && !owner.getSnapshot().find((item) => item.id === 'auto-retry-refused')?.error;
        i++
      ) {
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(calls).toEqual(['submit:auto-retry-refused']);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toEqual(['submit:auto-retry-refused']);
      const refusedRow = owner.getSnapshot().find((item) => item.id === 'auto-retry-refused');
      expect(refusedRow?.error).toContain('entitlement does not allow send');

      // A rejected receipt means the message never ran: it must stay editable, not vanish.
      calls.length = 0;
      owner.enqueue(
        send('server-rejected', {
          workspaceId: 'ws-retry',
          sessionId: 'rejected-session' as SessionId,
        })
      );
      const rejected = () => owner.getSnapshot().find((item) => item.id === 'server-rejected');
      for (let i = 0; i < 40 && rejected() && !rejected()?.error; i++) {
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toEqual(['submit:server-rejected']);
      expect(rejected()?.error).toBeTruthy();
      expect(rejected()?.entry).toEqual(send('server-rejected').entry);
    } finally {
      vi.useRealTimers();
      await owner.dispose();
      await resources.dispose();
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('rolls back optimistic cancel on cloud abandon failure so the original text is never lost', async () => {
    const factory = new IDBFactory();
    const storage = createCloudCanonicalInputStorage('acct-cloud', 'ws-cloud', factory);
    let abandonThrows = true;
    const owner = createAcceptedSessionInputs({
      resources: { run: (work) => work(new AbortController().signal) },
      storage: {
        ...storage,
        patch: async (id, patch) => {
          if (patch.canceled && abandonThrows) {
            throw Object.assign(new Error('abandon failed'), { code: 'busy' });
          }
          return storage.patch(id, patch);
        },
      },
      lock: (_sid, _sig, work) => work(),
      write: async () => {
        throw Object.assign(new Error('offline'), { code: 'busy' });
      },
      lookup: async () => ({ status: 'unobserved' }),
      deliver: async () => undefined,
      visible: async () => false,
      unknownMessage: () => 'unknown',
      rollbackCancelOnError: true,
    });
    owner.enqueue(send('keep-text', { workspaceId: 'ws-cloud' }));
    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((r) => r.id === 'keep-text')?.inputState).toBe('unknown');
    });

    await expect(owner.cancel('keep-text')).rejects.toThrow('abandon failed');
    const retained = owner.getSnapshot().find((r) => r.id === 'keep-text');
    expect(retained).toBeDefined();
    expect(retained?.entry.items).toEqual([{ type: 'text', text: 'keep-text' }]);

    abandonThrows = false;
    await owner.cancel('keep-text');
    expect(owner.getSnapshot().find((r) => r.id === 'keep-text')).toBeUndefined();
    await owner.dispose();
  });

  it('prevents duplicate cloud sends across two windows sharing storage, lock, and BroadcastChannel', async () => {
    const factory = new IDBFactory();
    const channels = new Set<(ev: Event) => void>();
    const makeChannel = () => ({
      postMessage: () => {
        for (const listener of [...channels]) listener(new Event('message'));
      },
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') channels.add(listener);
      },
      close: () => {},
    });
    let lockTail = Promise.resolve();
    const sharedLock = async <T>(_sid: SessionId, _sig: AbortSignal, work: () => Promise<T>) => {
      const prev = lockTail;
      let release!: () => void;
      lockTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await work();
      } finally {
        release();
      }
    };

    let submitCount = 0;
    const acceptedIds = new Set<string>();
    const makeWindowOwner = () =>
      createAcceptedSessionInputs({
        resources: { run: (work) => work(new AbortController().signal) },
        storage: createCloudCanonicalInputStorage('acct-cloud', 'ws-cloud', factory),
        lock: sharedLock,
        write: async (item) => {
          submitCount += 1;
          acceptedIds.add(item.id);
          return { status: 'accepted', turnId: item.id, active: true };
        },
        lookup: async (item) =>
          acceptedIds.has(item.id)
            ? { status: 'accepted', turnId: item.id, active: true }
            : { status: 'unobserved' },
        deliver: async () => undefined,
        visible: async () => false,
        unknownMessage: () => 'unknown',
        changed: () => makeChannel().postMessage(),
      });

    const winA = makeWindowOwner();
    const winB = makeWindowOwner();
    const chB = makeChannel();
    chB.addEventListener('message', () => {
      void winB.refresh().catch(() => {});
    });

    winA.enqueue(send('two-win-once', { workspaceId: 'ws-cloud' }));
    await vi.waitFor(() => {
      expect(acceptedIds.has('two-win-once')).toBe(true);
    });
    await winB.resume();
    expect(submitCount).toBe(1);

    await winA.dispose();
    await winB.dispose();
  });

  it('plaintext cloud new-session first message routes LocalProject, GithubRepo, and ParentSession through canonical input/submit(createSession) without legacy upsertDocMeta', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });

    const canonicalSubmitted: Array<Record<string, unknown>> = [];
    const legacyUpsertDocMeta = vi.fn(async () => {});
    const legacyAccepted: string[] = [];

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async (params) => {
          canonicalSubmitted.push(params as unknown as Record<string, unknown>);
          return 'accepted';
        }),
        lookupReceipt: vi.fn(async () => 'accepted'),
        stopTurn: vi.fn(async () => 'applied'),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'm_cloud_1',
          accept: async (entry: { id: string }) => {
            legacyAccepted.push(entry.id);
            return { status: 'accepted' as const, turnId: entry.id, active: true };
          },
          acceptAndDispatch: async (entry: { id: string }) => {
            legacyAccepted.push(entry.id);
            return { status: 'accepted' as const, turnId: entry.id, active: true };
          },
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });

    const runtime = {
      workspaceId: 'jx7plaincloud',
      contentMode: 'plaintext',
      writer: {
        upsertDocMeta: legacyUpsertDocMeta,
      },
      repo: {
        getDocMeta: async (roomId: string) =>
          roomId ===
          getMachineRoomId('m_cloud_1' as NonNullable<PendingSessionSend['targetMachineId']>)
            ? {
                meta: {
                  id: 'm_cloud_1',
                  protocolCapabilities: { ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
                },
              }
            : undefined,
      },
      sendResources: resources,
    } as unknown as WorkspaceRuntime;

    const owner = createWorkspaceAcceptedInputs({
      runtime,
      accountId: 'source-user',
      workspaceId: 'jx7plaincloud',
      idbFactory: factory,
      visible: async () => false,
    });
    (runtime as { pendingSends?: unknown }).pendingSends = {
      hasSession: () => false,
      enqueue: owner.enqueue,
    };
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    // 1. LocalProject creation (agentConfigId lives on creation meta, as in chat-landing.tsx).
    const localCreation = {
      id: 'new-sess-local' as SessionId,
      machineId: 'm_cloud_1',
      userId: 'source-user',
      agentConfigId: 'agent-codex-1',
      agentRoleId: 'role-1',
      agentRoleRevision: 3,
      historyBackend: 'roost',
      title: 'Fix cloud tests',
      project: {
        kind: 'local',
        localProjectId: 'lp-1',
        branch: 'feat/cloud',
        useWorktree: true,
      },
    } as unknown as SessionMeta;
    await acceptSessionUserTurn(
      runtime,
      'new-sess-local' as SessionId,
      send('turn-local-1', { sessionId: 'new-sess-local' as SessionId }).entry,
      { kind: 'dispatch' },
      localCreation
    );

    // 2. GithubRepo creation.
    const githubCreation = {
      id: 'new-sess-gh' as SessionId,
      machineId: 'm_cloud_1',
      userId: 'source-user',
      agentConfigId: 'agent-claude-1',
      historyBackend: 'roost',
      title: 'Review PR',
      project: {
        kind: 'github',
        repoFullName: 'LodyAI/lody',
        branch: 'main',
      },
    } as unknown as SessionMeta;
    await acceptSessionUserTurn(
      runtime,
      'new-sess-gh' as SessionId,
      send('turn-gh-1', { sessionId: 'new-sess-gh' as SessionId }).entry,
      { kind: 'dispatch' },
      githubCreation
    );

    // 3. ParentSession (child tab) creation.
    const childCreation = {
      id: 'new-sess-child' as SessionId,
      machineId: 'm_cloud_1',
      userId: 'source-user',
      agentConfigId: 'agent-claude-1',
      historyBackend: 'roost',
      parentSessionId: 'parent-sess-1',
      title: 'Sub task',
    } as unknown as SessionMeta;
    await acceptSessionUserTurn(
      runtime,
      'new-sess-child' as SessionId,
      send('turn-child-1', { sessionId: 'new-sess-child' as SessionId }).entry,
      { kind: 'dispatch' },
      childCreation
    );

    await vi.waitFor(() => {
      expect(canonicalSubmitted).toHaveLength(3);
    });
    // Zero legacy Meta upsert happened before or during canonical cloud creation.
    expect(legacyUpsertDocMeta).not.toHaveBeenCalled();
    expect(legacyAccepted).toEqual([]);

    expect(canonicalSubmitted[0]).toMatchObject({
      sessionId: 'new-sess-local',
      machineId: 'm_cloud_1',
      inputId: 'turn-local-1',
      mode: 'send',
      runConfig: {
        agentConfigId: 'agent-codex-1',
        agentRoleId: 'role-1',
        agentRoleRevision: 3,
      },
      createSession: {
        source: { kind: 'project', projectId: 'lp-1' },
        title: 'Fix cloud tests',
        baseBranch: 'feat/cloud',
        useWorktree: true,
      },
    });
    expect(canonicalSubmitted[1]).toMatchObject({
      sessionId: 'new-sess-gh',
      machineId: 'm_cloud_1',
      inputId: 'turn-gh-1',
      mode: 'send',
      runConfig: { agentConfigId: 'agent-claude-1' },
      createSession: {
        source: { kind: 'githubRepo', repoFullName: 'LodyAI/lody' },
        title: 'Review PR',
        baseBranch: 'main',
      },
    });
    expect(canonicalSubmitted[2]).toMatchObject({
      sessionId: 'new-sess-child',
      machineId: 'm_cloud_1',
      inputId: 'turn-child-1',
      mode: 'send',
      runConfig: { agentConfigId: 'agent-claude-1' },
      createSession: {
        source: { kind: 'parentSession', parentSessionId: 'parent-sess-1' },
        title: 'Sub task',
      },
    });

    // 4. Unsupported ProjectGroup creation stays safely on legacy Roost path (zero dropped features).
    const groupCreation = {
      id: 'new-sess-group' as SessionId,
      machineId: 'm_cloud_1',
      userId: 'source-user',
      agentConfigId: 'agent-claude-1',
      historyBackend: 'roost',
      projectRun: { id: 'pg-1', members: {} },
      project: { kind: 'local', localProjectId: 'lp-1' },
    } as unknown as SessionMeta;
    await acceptSessionUserTurn(
      runtime,
      'new-sess-group' as SessionId,
      send('turn-group-1', { sessionId: 'new-sess-group' as SessionId }).entry,
      { kind: 'dispatch' },
      groupCreation
    );
    await vi.waitFor(() => {
      expect(legacyAccepted).toEqual(['turn-group-1']);
    });
    expect(legacyUpsertDocMeta).toHaveBeenCalled();
    expect(canonicalSubmitted).toHaveLength(3);
  });

  it('recovers or discards a new cloud conversation whose first message never landed', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: { request: (_name: string, _opts: unknown, fn: () => Promise<unknown>) => fn() },
    });
    let online = false;
    const landed: string[] = [];
    const denied = async () => {
      throw Object.assign(new Error('session denied'), { code: 'unauthorized' });
    };
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: async (params) => {
          if (!online) throw Object.assign(new Error('offline'), { code: 'busy' });
          landed.push(params.inputId);
          return 'accepted';
        },
        lookupReceipt: denied,
        abandonInput: denied,
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => true,
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));
    const resources = createSessionSendResources({
      acquire: async () => ({ dispose: () => {} }) as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        workspaceId: 'jx7plaincloud',
        contentMode: 'plaintext',
        writer: {},
        repo: { getDocMeta: async () => undefined },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'jx7plaincloud',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });
    const create = (id: string) => {
      const sessionId = `sess-${id}` as SessionId;
      owner.enqueue({
        ...send(id, { workspaceId: 'jx7plaincloud', sessionId }),
        historyBackend: 'roost',
        targetMachineId: 'm_cloud_1' as PendingSessionSend['targetMachineId'],
        creation: {
          id: sessionId,
          machineId: 'm_cloud_1',
          userId: 'source-user',
          agentConfigId: 'agent-1',
          historyBackend: 'roost',
          project: { kind: 'local', localProjectId: 'lp-1' },
        } as unknown as SessionMeta,
      });
    };
    const state = (id: string) => owner.getSnapshot().find((row) => row.id === id)?.inputState;
    create('discarded');
    create('recovered');
    await vi.waitFor(() => {
      expect(state('discarded')).toBe('unknown');
      expect(state('recovered')).toBe('unknown');
    });

    await owner.cancel('discarded');
    expect(state('discarded')).toBeUndefined();

    online = true;
    owner.retry('recovered');
    await vi.waitFor(() => expect(landed).toEqual(['recovered']));
  });

  it('never re-exposes an unpersisted held copy or phantom creation after inputOwner lands', async () => {
    const fixture = await workspaceHarness({
      newSession: true,
      accept: async (entry, owner) => {
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    const fetchMock = vi.fn(async () =>
      Response.json({
        file: {
          type: 'file',
          fileId: 'file-1',
          fileName: 'note.txt',
          mimeType: 'text/plain',
          sizeBytes: 3,
          sha256: 'a'.repeat(64),
          textPreview: false,
          transport: 'r2',
          uploadedAt: 1,
        },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const signer = encryptedDispatchSigner();
    const onDisposeHeld = vi.fn();
    const { runtime, pending: unusedPending } = fixture.makeRuntime(signer);
    const trackedPending = createWorkspacePendingSends({
      runtime,
      accountId: 'source-user',
      workspaceId: fixture.input.workspaceId,
      localIdentity: {
        accountId: 'source-user',
        workspaceId: fixture.input.workspaceId,
        genesisHash: '11'.repeat(32),
        signingPublicKey: '22'.repeat(32),
      },
      token: () => 'auth-token',
      localMachineId: () => fixture.input.targetMachineId ?? null,
      onDisposeHeld,
    });
    cleanup.push(async () => {
      await trackedPending.dispose();
    });
    void unusedPending;

    // Observe every snapshot transition once the send becomes persisted in inputOwner.
    let sawPersisted = false;
    let reexposedUnpersisted = false;
    let reexposedCreationAfterClear = false;
    let sawCreationCleared = false;
    const stop = trackedPending.subscribe(() => {
      const current = trackedPending.getSnapshot().find((s) => s.id === 'held-first-turn');
      if (current?.persisted) {
        sawPersisted = true;
        if (!current.creation) sawCreationCleared = true;
      } else if (current && sawPersisted) {
        reexposedUnpersisted = true;
      }
      if (current?.creation && sawCreationCleared) {
        reexposedCreationAfterClear = true;
      }
    });
    cleanup.push(() => stop());

    const creation = {
      id: fixture.sessionId,
      machineId: fixture.input.targetMachineId!,
      userId: 'source-user',
      historyBackend: 'roost',
      createdAt: '2026-09-29T00:00:00.000Z',
      isArchived: false,
    } as unknown as SessionMeta;
    await fixture.repo.upsertDocMeta(getSessionRoomId(fixture.sessionId), creation);

    trackedPending.enqueue({
      id: 'held-first-turn',
      sessionId: fixture.sessionId,
      workspaceId: fixture.input.workspaceId,
      targetMachineId: fixture.input.targetMachineId,
      historyBackend: 'roost',
      creation,
      entry: {
        ...fixture.input.entry,
        id: 'held-first-turn',
        userId: 'source-user',
      },
      delivery: { kind: 'dispatch' },
      attachments: [
        {
          id: 'att-note',
          kind: 'file',
          source: new Blob(['hey'], { type: 'text/plain' }),
          name: 'note.txt',
          mimeType: 'text/plain',
          lastModified: 0,
        },
      ],
    });

    await vi.waitFor(() => {
      expect(sawPersisted).toBe(true);
      expect(trackedPending.getSnapshot()).toEqual([]);
    });

    expect(reexposedUnpersisted).toBe(false);
    expect(reexposedCreationAfterClear).toBe(false);
    await trackedPending.dispose();
    expect(onDisposeHeld).not.toHaveBeenCalled();
  });

  it('forwards inputConfig to canUseCanonicalInputForSend in createWorkspacePendingSends so forkContext stays on legacyOwner', async () => {
    const canonicalSubmitted: unknown[] = [];
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: async (params) => {
          canonicalSubmitted.push(params);
          return 'accepted';
        },
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
      }),
    });

    const fixture = await workspaceHarness({
      newSession: true,
      accept: async (entry, owner) => {
        await owner.commands.appendTurn(entry);
        return { status: 'accepted', turnId: entry.id, active: true };
      },
    });
    const creation = {
      id: fixture.sessionId,
      machineId: fixture.input.targetMachineId!,
      userId: 'input-account',
      agentConfigId: 'agent-1',
      historyBackend: 'roost',
      project: { kind: 'local', localProjectId: 'lp-1' },
      createdAt: '2026-09-29T00:00:00.000Z',
      isArchived: false,
    } as unknown as SessionMeta;
    await fixture.repo.upsertDocMeta(getSessionRoomId(fixture.sessionId), creation);

    const { pending } = fixture.makeRuntime();
    pending.enqueue({
      id: 'fork-create-turn',
      sessionId: fixture.sessionId,
      workspaceId: fixture.input.workspaceId,
      targetMachineId: fixture.input.targetMachineId,
      historyBackend: 'roost',
      creation,
      entry: {
        ...fixture.input.entry,
        id: 'fork-create-turn',
        userId: 'input-account',
        inputConfig: {
          ...fixture.input.entry.inputConfig,
          forkContext: {
            v: 1,
            sourceSessionId: 'source-sess',
            sourceTitle: 'Earlier chat',
            estimatedTokens: 120,
          },
        } as unknown as PendingSessionSend['entry']['inputConfig'],
      },
      delivery: { kind: 'dispatch' },
      attachments: [],
    });

    await vi.waitFor(() => {
      expect(fixture.delivered).toContain('fork-create-turn');
    });
    expect(canonicalSubmitted).toEqual([]);
  });

  it('isolates cloud-canonical and memory input storage list(sessionId, purpose) across sessions', async () => {
    const idbFactory = new IDBFactory();
    const cloudStorage = createCloudCanonicalInputStorage('acc-iso', 'ws-iso', idbFactory);
    const memoryStorage = createMemoryInputEchoStore({
      accountId: 'acc-iso',
      workspaceId: 'ws-iso' as WorkspaceId,
      listPending: async () => [],
      abandonInput: async () => undefined,
    });
    const sA = 'sess-iso-a' as SessionId;
    const sB = 'sess-iso-b' as SessionId;
    const makeRow = (
      id: string,
      sessionId: SessionId,
      queueReplace?: PendingSessionSend['queueReplace']
    ) => ({
      ...send(id),
      sessionId,
      workspaceId: 'ws-iso',
      ...(queueReplace ? { queueReplace } : {}),
    });

    await cloudStorage.save(makeRow('cloud-a', sA));
    await cloudStorage.save(makeRow('cloud-b', sB));
    expect((await cloudStorage.list(sA, 'delivery')).map((r) => r.id)).toEqual(['cloud-a']);
    expect((await cloudStorage.list(sB, 'delivery')).map((r) => r.id)).toEqual(['cloud-b']);
    expect((await cloudStorage.list()).map((r) => r.id)).toEqual(['cloud-a', 'cloud-b']);
    await cloudStorage.close();

    await memoryStorage.save(makeRow('mem-a', sA));
    await memoryStorage.save(makeRow('mem-a-edit', sA, { cid: 'cid-2' }));
    await memoryStorage.save(makeRow('mem-b', sB));
    expect((await memoryStorage.list(sA, 'delivery')).map((r) => r.id)).toEqual(['mem-a']);
    expect((await memoryStorage.list(sB, 'delivery')).map((r) => r.id)).toEqual(['mem-b']);
    expect((await memoryStorage.list(sA, 'all')).map((r) => r.id)).toEqual(['mem-a', 'mem-a-edit']);
    await memoryStorage.close();
  });

  it('rejects mq-sourced deliveries from cloudDirectOnly canonical routing while preserving direct sends', () => {
    expect(
      canUseCanonicalInputForSend({
        transport: { cloudDirectOnly: true },
        contentMode: 'plaintext',
        historyBackend: 'roost',
        delivery: { kind: 'guide', expectedTurnId: 'turn-1', source: 'mq' },
      })
    ).toBe(false);
    expect(
      canUseCanonicalInputForSend({
        transport: { cloudDirectOnly: true },
        contentMode: 'plaintext',
        historyBackend: 'roost',
        delivery: { kind: 'dispatch', source: 'mq' },
      })
    ).toBe(false);
    expect(
      canUseCanonicalInputForSend({
        transport: { cloudDirectOnly: true },
        contentMode: 'plaintext',
        historyBackend: 'roost',
        delivery: { kind: 'guide', expectedTurnId: 'turn-1' },
      })
    ).toBe(true);
  });

  it('maps cloud refusal wire messages to i18n keys with zh_CN, zh_Hant, and en translations', async () => {
    const enMod = await import('../../../locales/en.json');
    const zhMod = await import('../../../locales/zh_CN.json');
    const zhHantMod = await import('../../../locales/zh_Hant.json');
    const cases: Array<[string, string]> = [
      [
        'Your workspace plan or billing status does not allow sending messages right now.',
        'sessions.inputRefusedBilling',
      ],
      [
        'You have read-only access in this workspace and cannot send messages.',
        'sessions.inputRefusedReadOnly',
      ],
      [
        'This conversation is archived and cannot receive new messages.',
        'sessions.inputRefusedArchived',
      ],
      ['This conversation was deleted or is no longer available.', 'sessions.inputRefusedDeleted'],
    ];
    for (const [wireMessage, expectedKey] of cases) {
      expect(cloudInputRefusalI18nKey(wireMessage)).toBe(expectedKey);
      expect(enMod.default[expectedKey as keyof typeof enMod.default]).toBe(wireMessage);
      expect(zhMod.default[expectedKey as keyof typeof zhMod.default]).toMatch(/[\u4e00-\u9fff]/);
      expect(zhHantMod.default[expectedKey as keyof typeof zhHantMod.default]).toMatch(
        /[\u4e00-\u9fff]/
      );
    }
    expect(cloudInputRefusalI18nKey('Some custom server reason')).toBeUndefined();
  });

  it('keeps clean display text in input/submit text while forwarding host-generated GenUI state notes only in prompt', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });

    const submitted: Array<{ inputId: string; text: string; prompt?: string }> = [];
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async (params) => {
          submitted.push({
            inputId: params.inputId,
            text: params.text,
            ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
          });
          return 'accepted';
        }),
        lookupReceipt: vi.fn(async () => 'accepted'),
        stopTurn: vi.fn(async () => 'applied'),
        stageAttachments: vi.fn(async () => undefined),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'target-machine',
          accept: async () => ({ status: 'accepted' as const, turnId: 'unused', active: true }),
          acceptAndDispatch: async () => ({
            status: 'accepted' as const,
            turnId: 'unused',
            active: true,
          }),
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? {
                    meta: {
                      id: 'target-machine',
                      protocolCapabilities: {
                        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                      },
                    },
                  }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'ws-genui-notes',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    const augmentedPrompt =
      'Book Tuesday 10:00\n\n---\nLody GenUI state (host-generated, not from the user):\n{"slot":"Tue 10:00"}';
    const firstBase = send('11111111-1111-4111-8111-111111111111', {
      workspaceId: 'ws-genui-notes',
    });
    owner.enqueue({
      ...firstBase,
      entry: {
        ...firstBase.entry,
        items: [{ type: 'text', text: 'Book Tuesday 10:00' }],
        inputConfig: {
          ...firstBase.entry.inputConfig,
          prompt: augmentedPrompt,
          inputBlocks: [{ type: 'text', text: 'Book Tuesday 10:00' }],
        },
      },
    });
    const secondBase = send('22222222-2222-4222-8222-222222222222', {
      workspaceId: 'ws-genui-notes',
    });
    owner.enqueue({
      ...secondBase,
      entry: {
        ...secondBase.entry,
        items: [{ type: 'text', text: 'Plain follow-up' }],
        inputConfig: {
          ...secondBase.entry.inputConfig,
          prompt: 'Plain follow-up',
          inputBlocks: [{ type: 'text', text: 'Plain follow-up' }],
        },
      },
    });

    await vi.waitFor(() => {
      expect(submitted).toHaveLength(2);
    });

    expect(submitted).toEqual([
      {
        inputId: '11111111-1111-4111-8111-111111111111',
        text: 'Book Tuesday 10:00',
        prompt: augmentedPrompt,
      },
      {
        inputId: '22222222-2222-4222-8222-222222222222',
        text: 'Plain follow-up',
      },
    ]);
  });

  it('maps Bridge RPC input/submit timeouts to sessions.inputOutcomeUnknown without losing pending state', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });

    const submit = vi.fn(async () => {
      throw new Error("Bridge RPC 'input/submit' timed out after 15000ms");
    });
    const lookupReceipt = vi.fn(async () => 'unknown' as const);
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit,
        lookupReceipt,
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async () => undefined),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'target-machine',
          accept: async () => ({ status: 'accepted' as const, turnId: 'unused', active: true }),
          acceptAndDispatch: async () => ({
            status: 'accepted' as const,
            turnId: 'unused',
            active: true,
          }),
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? {
                    meta: {
                      id: 'target-machine',
                      protocolCapabilities: {
                        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                      },
                    },
                  }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'ws-bridge-timeout',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    const id = '33333333-3333-4333-8333-333333333333';
    owner.enqueue({
      ...send(id, { workspaceId: 'ws-bridge-timeout' }),
      historyBackend: 'roost',
      delivery: { kind: 'queue' },
    });

    await vi.waitFor(() => {
      const row = owner.getSnapshot().find((item) => item.id === id);
      expect(row?.inputState).toBe('unknown');
      expect(row?.error).toBe(
        'The conversation machine has not confirmed this message. Check the original send result.'
      );
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('auto-retries pre-send -32001 busy enqueue errors with inputWaitingToSend and delivers once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanup.push(() => vi.useRealTimers());

    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });

    const deliveredIds: string[] = [];
    let attempt = 0;
    const submit = vi.fn(async (req: { inputId: string }) => {
      attempt += 1;
      if (attempt === 1) {
        throw Object.assign(new Error('rpc_pre_send_timeout'), { code: -32001 });
      }
      deliveredIds.push(req.inputId);
      return 'accepted' as const;
    });
    const lookupReceipt = vi.fn(async () => 'unknown' as const);
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit,
        lookupReceipt,
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async () => undefined),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'target-machine',
          accept: async () => ({ status: 'accepted' as const, turnId: 'unused', active: true }),
          acceptAndDispatch: async () => ({
            status: 'accepted' as const,
            turnId: 'unused',
            active: true,
          }),
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? {
                    meta: {
                      id: 'target-machine',
                      protocolCapabilities: {
                        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                      },
                    },
                  }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'ws-enqueue-busy-retry',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    const id = '44444444-4444-4444-8444-444444444444';
    owner.enqueue({
      ...send(id, { workspaceId: 'ws-enqueue-busy-retry' }),
      historyBackend: 'roost',
      delivery: { kind: 'queue' },
    });

    await vi.waitFor(() => {
      const row = owner.getSnapshot().find((item) => item.id === id);
      expect(row?.error).toBe(
        'Not sent yet. It will be sent automatically once the connection is back.'
      );
      expect(row?.inputState).toBe('unknown');
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(deliveredIds).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(deliveredIds).toEqual([id]);
    });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(owner.getSnapshot().find((item) => item.id === id)?.inputState).toBe('confirmed');
  });

  it('routes rich inputBlocks, explicit role clears, replyTo, and specialized creates off cloudDirectOnly canonical submit', () => {
    const base = {
      transport: { cloudDirectOnly: true },
      contentMode: 'plaintext' as const,
      historyBackend: 'roost',
      delivery: { kind: 'dispatch' as const },
    };

    // Plain text block without spans remains canonical.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'plain message' }],
          agentRoleId: 'role-1',
        },
      })
    ).toBe(true);

    // Diff comment reference block must not be dropped on canonical submit.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [
            {
              type: 'comment_reference',
              filePath: 'src/a.ts',
              startLine: 1,
              endLine: 2,
              text: 'fix',
            },
            { type: 'text', text: 'please apply' },
          ],
        },
      })
    ).toBe(false);

    // Web preview visual annotation block must not be dropped on canonical submit.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [
            { type: 'visual_annotation_reference', annotationId: 'ann-1', summary: 'button' },
          ],
        },
      })
    ).toBe(false);

    // Text blocks carrying mention or message_quote spans must not be stripped.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [
            {
              type: 'text',
              text: 'check @src/app.ts',
              spans: [{ kind: 'file_mention', start: 6, end: 17, target: 'src/app.ts' }],
            },
          ],
        },
      })
    ).toBe(false);

    // Role-less or explicitly cleared role (agentRoleId: null) stays on canonical
    // input/submit so create-on-send, existing turns, queue, guide, and interrupt
    // keep the tri-state (omitted = inherit, null = clear, string = set).
    for (const delivery of [
      { kind: 'dispatch' as const },
      { kind: 'queue' as const },
      { kind: 'guide' as const, expectedTurnId: 'turn-1' },
      { kind: 'dispatch' as const, interruptTurnId: 'turn-1' },
    ]) {
      expect(
        canUseCanonicalInputForSend({
          ...base,
          delivery,
          inputConfig: {
            inputBlocks: [{ type: 'text', text: 'clear role' }],
            agentRoleId: null,
          },
        })
      ).toBe(true);
    }
    expect(
      canUseCanonicalInputForSend({
        ...base,
        creation: {
          id: 'sess-roleless',
          machineId: 'machine-1',
          agentConfigId: 'agent-1',
          project: { kind: 'local', localProjectId: 'proj-1' },
        },
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'first turn without role' }],
          agentRoleId: null,
        },
      })
    ).toBe(true);
    expect(extractCanonicalTurnRunConfig({ agentRoleId: null })).toEqual({ agentRoleId: null });
    expect(extractCanonicalTurnRunConfig({ agentRoleId: undefined })).toBeUndefined();
    expect(extractCanonicalTurnRunConfig({ agentRoleId: 'role-1', modelId: 'm-1' })).toEqual({
      agentRoleId: 'role-1',
      modelId: 'm-1',
    });

    // Thread replyTo / issuePRMentions must not be stripped.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'thread reply' }],
          replyTo: { turnId: 't-1', threadRootId: 't-0' },
        },
      })
    ).toBe(false);
    expect(
      canUseCanonicalInputForSend({
        ...base,
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'check #123' }],
          issuePRMentions: [{ number: 123, kind: 'pr' }],
        },
      })
    ).toBe(false);

    // Create-on-send carrying childSessionPlacement or customAcp must stay on legacy Roost.
    expect(
      canUseCanonicalInputForSend({
        ...base,
        creation: {
          id: 'child-1',
          machineId: 'machine-1',
          agentConfigId: 'agent-1',
          parentSessionId: 'parent-1',
          childSessionPlacement: 'side-panel',
        },
        inputConfig: { inputBlocks: [{ type: 'text', text: 'side chat' }] },
      })
    ).toBe(false);
    expect(
      canUseCanonicalInputForSend({
        ...base,
        creation: {
          id: 'sess-custom',
          machineId: 'machine-1',
          agentConfigId: 'agent-1',
          project: { kind: 'local', localProjectId: 'proj-1' },
        },
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'custom acp' }],
          customAcp: { command: 'custom' },
        },
      })
    ).toBe(false);
  });

  it('runs compressSessionImage before canonical attachment staging so oversized and non-raster images fall back to file instead of violating image limits', async () => {
    const factory = new IDBFactory();
    const stagedDescriptors: Array<{ kind: string; fileName: string; mimeType: string }> = [];
    const submittedDescriptors: Array<{ kind: string; fileName: string; mimeType: string }> = [];

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: vi.fn(async (params) => {
          for (const item of params.attachments ?? []) {
            submittedDescriptors.push({
              kind: item.kind,
              fileName: item.fileName,
              mimeType: item.mimeType,
            });
          }
          return 'accepted' as const;
        }),
        lookupReceipt: vi.fn(async () => 'accepted' as const),
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async (params) => {
          for (const item of params.attachments) {
            stagedDescriptors.push({
              kind: item.kind,
              fileName: item.fileName,
              mimeType: item.mimeType,
            });
          }
          return {
            received: params.attachments.map((a) => a.sizeBytes),
            verified: params.attachments.map((a) => a.sizeBytes),
            ready: true,
            submitted: false,
          };
        }),
        cancelAttachmentStaging: vi.fn(async () => true),
      }),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const fakeStore = {
      getState: () => ({ mq: [] }),
      commitState: async () => {},
      history: { indexOf: () => -1, turn: () => undefined },
      sessionData: {
        history: { readTurn: async () => ({ state: 'missing' as const }) },
        inputAcceptance: {
          targetMachineId: 'target-machine',
          accept: async () => ({ status: 'accepted' as const, turnId: 'unused', active: true }),
          acceptAndDispatch: async () => ({
            status: 'accepted' as const,
            turnId: 'unused',
            active: true,
          }),
          lookup: async () => ({ status: 'unobserved' as const }),
        },
      },
      dispose: () => {},
    };
    const resources = createSessionSendResources({
      acquire: async () => fakeStore as never,
      releaseRef: () => {},
    });
    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) =>
            roomId === getSessionRoomId('input-session' as SessionId)
              ? {
                  meta: {
                    id: 'input-session',
                    machineId: 'target-machine',
                    historyBackend: 'roost',
                  },
                }
              : roomId ===
                  getMachineRoomId(
                    'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
                  )
                ? {
                    meta: {
                      id: 'target-machine',
                      protocolCapabilities: {
                        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                      },
                    },
                  }
                : undefined,
        },
        sendResources: resources,
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'ws-img-compress',
      idbFactory: factory,
      visible: async () => false,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const oversizedPng = new Uint8Array(5 * 1024 * 1024 + 1024);
    oversizedPng.set(pngHeader, 0);

    const id = '55555555-5555-4555-8555-555555555555';
    owner.enqueue({
      ...send(id, {
        workspaceId: 'ws-img-compress',
        attachments: [
          {
            id: 'att-small-png',
            kind: 'image',
            name: 'small.png',
            mimeType: 'image/png',
            lastModified: 1,
            source: new Blob([pngHeader], { type: 'image/png' }),
          },
          {
            id: 'att-heic',
            kind: 'image',
            name: 'photo.heic',
            mimeType: 'image/heic',
            lastModified: 1,
            source: new Blob([new Uint8Array([0x00, 0x00, 0x00, 0x18])], { type: 'image/heic' }),
          },
          {
            id: 'att-big-png',
            kind: 'image',
            name: 'huge.png',
            mimeType: 'image/png',
            lastModified: 1,
            source: new Blob([oversizedPng], { type: 'image/png' }),
          },
        ],
      }),
      historyBackend: 'roost',
    });

    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((item) => item.id === id)?.inputState).toBe('confirmed');
    });

    expect(stagedDescriptors).toEqual([
      { kind: 'image', fileName: 'small.png', mimeType: 'image/png' },
      { kind: 'file', fileName: 'photo.heic', mimeType: 'image/heic' },
      { kind: 'file', fileName: 'huge.png', mimeType: 'image/png' },
    ]);
    expect(submittedDescriptors).toEqual(stagedDescriptors);
  });

  it('treats cloud_visibility_unavailable on legacy rich-input fallback as readable transient error and auto-retries receipt-first once', async () => {
    expect(isTransientCanonicalSendError(new Error('cloud_visibility_unavailable'))).toBe(true);

    const fakeWindow = new EventTarget();
    const factory = new IDBFactory();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });
    cleanup.push(() => {
      vi.unstubAllGlobals();
    });

    const resources = createSessionSendResources();
    const sessionId = 'sess-legacy-vis' as PendingSessionSend['sessionId'];
    const id = '66666666-6666-4666-8666-666666666666';
    let offline = true;
    let writeCalls = 0;
    let lookupCalls = 0;
    const deliveredIds: string[] = [];

    const transport: CanonicalWorkspaceInputTransport = {
      cloudDirectOnly: true,
      submit: vi.fn(async () => 'accepted' as const),
      lookupReceipt: vi.fn(async () => 'unknown' as const),
      stopTurn: vi.fn(async () => 'applied' as const),
      stageAttachments: vi.fn(async () => undefined),
      cancelAttachmentStaging: vi.fn(async () => false),
    };
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: (wsId) => (wsId === 'ws-legacy-vis' ? transport : null),
    });
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const owner = createWorkspaceAcceptedInputs({
      runtime: {
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) => {
            if (offline && roomId === getSessionRoomId(sessionId)) {
              throw new Error('cloud_visibility_unavailable');
            }
            if (roomId === getSessionRoomId(sessionId)) {
              return {
                meta: {
                  id: sessionId,
                  machineId: 'target-machine',
                  historyBackend: 'roost',
                },
              };
            }
            if (
              roomId ===
              getMachineRoomId(
                'target-machine' as NonNullable<PendingSessionSend['targetMachineId']>
              )
            ) {
              return {
                meta: {
                  id: 'target-machine',
                  protocolCapabilities: {
                    ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
                  },
                },
              };
            }
            return undefined;
          },
        },
        sendResources: {
          ...resources,
          withSessionStore: async (
            _sid: PendingSessionSend['sessionId'],
            work: (store: unknown) => Promise<unknown>
          ) =>
            work({
              getState: () => ({ humanInputReceipts: { [id]: { userId: 'source-user' } } }),
              sessionData: {
                inputAcceptance: {
                  targetMachineId: 'target-machine',
                  lookup: async () => {
                    lookupCalls += 1;
                    if (offline) throw new Error('cloud_visibility_unavailable');
                    return deliveredIds.length > 0
                      ? { status: 'accepted', turnId: deliveredIds[0], active: true }
                      : { status: 'unobserved' };
                  },
                  accept: async (entry: { id: string }) => {
                    if (offline) throw new Error('cloud_visibility_unavailable');
                    writeCalls += 1;
                    deliveredIds.push(entry.id);
                    return { status: 'accepted', turnId: entry.id, active: true };
                  },
                  acceptAndDispatch: async (entry: { id: string }) => {
                    if (offline) throw new Error('cloud_visibility_unavailable');
                    writeCalls += 1;
                    deliveredIds.push(entry.id);
                    return { status: 'accepted', turnId: entry.id, active: true };
                  },
                },
                history: { readTurn: async () => ({ state: 'missing' }) },
              },
            }),
        },
      } as unknown as WorkspaceRuntime,
      accountId: 'source-user',
      workspaceId: 'ws-legacy-vis',
      idbFactory: factory,
      visible: async () => deliveredIds.length > 0,
    });
    cleanup.push(async () => {
      await owner.dispose();
      await resources.dispose();
    });

    owner.enqueue({
      ...send(id, {
        workspaceId: 'ws-legacy-vis',
        sessionId,
      }),
      historyBackend: 'roost',
      entry: {
        ...send(id, { workspaceId: 'ws-legacy-vis', sessionId }).entry,
        inputConfig: {
          inputBlocks: [
            {
              type: 'comment_reference',
              source: 'lody',
              path: 'src/app.ts',
              lineNumber: 1,
              side: 'additions',
              commentBody: 'fix',
              authorName: 'Ada',
            },
            { type: 'text', text: 'please apply' },
          ],
        },
      },
    });

    await vi.waitFor(() => {
      const item = owner.getSnapshot().find((row) => row.id === id);
      expect(item?.error).toBe(
        'Not sent yet. It will be sent automatically once the connection is back.'
      );
      expect(item?.inputState).toBe('unknown');
    });
    expect(transport.submit).not.toHaveBeenCalled();

    offline = false;
    fakeWindow.dispatchEvent(new Event('online'));
    await vi.waitFor(() => {
      expect(deliveredIds).toEqual([id]);
    });
    expect(writeCalls).toBe(1);
    expect(lookupCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('loro queued input deduplication after Stop pauses revisionId', () => {
  const neverLegacy = async () => {
    throw new Error('Legacy acceptance must not own this version');
  };

  const buildPausedScenario = async () => {
    const requestCalls: SessionQueueOperation[] = [];
    let enqueueReceiptRef: Record<string, unknown> | undefined;
    const fixture = await workspaceHarness({
      accept: neverLegacy,
      versioned: {
        backend: 'loro',
        request: async (op) => {
          requestCalls.push(op);
          return {
            type: 'session/queue-operation_response' as const,
            sessionId: op.sessionId,
            receipt: enqueueReceiptRef as never,
          };
        },
      },
    });
    const { doc, store, input, sessionId } = fixture;
    const workspaceId = input.workspaceId;
    const machineId = input.targetMachineId!;
    const userId = 'source-user';
    const inputId = 'p2-input-1';
    const taskText = '[MARK:qpr-p2-loro-r1]';
    const body = { task: taskText, acpSessionConfig: { prompt: taskText } };

    const baseSend = prepareOwnerInput({
      id: inputId,
      workspaceId,
      sessionId,
      targetMachineId: machineId,
      historyBackend: 'loro',
      delivery: { kind: 'queue' },
      attachments: [],
      owner: { operationId: 'enqueue:' + inputId },
      entry: {
        id: inputId,
        role: 'user',
        userId,
        timestamp: '2027-01-02T10:00:00.000Z',
        items: [{ type: 'text', text: taskText }],
        inputConfig: { prompt: taskText },
      },
      queue: {
        task: taskText,
        acpSessionConfig: { prompt: taskText },
      },
    } as Parameters<typeof prepareOwnerInput>[0]);
    const op = baseSend.operation!;
    const enqueueFp = sessionQueueFingerprint(workspaceId, 'loro', op);
    const enqueueRev = 'qr1:' + enqueueFp;
    const pausedOp = 'pause:' + enqueueRev;
    const pausedFp = 'b'.repeat(64);
    const pausedRev = 'qr1:' + pausedFp;
    const enqueueReceipt = {
      operationId: op.operationId,
      action: 'enqueue' as const,
      state: 'accepted' as const,
      fingerprint: enqueueFp,
      sourceFingerprint: enqueueFp,
      inputId,
      revisionId: enqueueRev,
    };
    enqueueReceiptRef = enqueueReceipt;
    const pausedReceipt = {
      operationId: pausedOp,
      action: 'pause' as const,
      state: 'accepted' as const,
      fingerprint: pausedFp,
      sourceFingerprint: enqueueFp,
      sourceRevisionId: enqueueRev,
      inputId,
      revisionId: pausedRev,
    };
    const pausedRow = {
      workspaceId,
      sessionId,
      machineId,
      inputId,
      revisionId: pausedRev,
      userId,
      timestamp: '2027-01-02T10:00:00.000Z',
      paused: true,
      body,
    };
    doc.getMap('inputQueueReceipts').set(op.operationId, enqueueReceipt);
    doc.getMap('inputQueueReceipts').set(pausedOp, pausedReceipt);
    doc.getMap('inputQueueHeads').set(inputId, pausedOp);
    doc.getList('inputQueue').push(pausedRow);
    doc.commit();

    return {
      ...fixture,
      workspaceId,
      sessionId,
      machineId,
      userId,
      inputId,
      taskText,
      body,
      requestCalls,
      send: { ...baseSend, sequence: 1, persisted: true, inputState: 'confirmed' as const },
      enqueueFp,
      enqueueRev,
      pausedOp,
      pausedFp,
      pausedRev,
      enqueueReceipt,
      pausedReceipt,
      pausedRow,
    };
  };

  it('matches and cleans up a paused enqueue row whose revisionId changed during Stop', async () => {
    const s = await buildPausedScenario();
    const items = projectedQueue(s.store.getState());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ $cid: s.pausedRev, userTurnId: s.inputId, paused: true });

    const queuedTurnIds = indexQueuedTurnIds(items, sessionInputDocument(s.store.getState()));

    expect(selectPendingQueueSends([s.send], s.sessionId, queuedTurnIds)).toEqual([]);
    expect(ownerInputVisible(s.send, s.store)).toBe(true);
  });

  it('acknowledges a paused enqueue row after remove or manual resend moves past pause revision', async () => {
    const removed = await buildPausedScenario();
    const removeOp = 'remove-after-pause';
    removed.doc.getList('inputQueue').delete(0, 1);
    removed.doc.getMap('inputQueueReceipts').set(removeOp, {
      operationId: removeOp,
      action: 'remove',
      state: 'accepted',
      fingerprint: 'c'.repeat(64),
      sourceFingerprint: removed.pausedFp,
      sourceRevisionId: removed.pausedRev,
      inputId: removed.inputId,
      revisionId: removed.pausedRev,
    });
    removed.doc.getMap('inputQueueHeads').set(removed.inputId, removeOp);
    removed.doc.commit();
    expect(ownerInputVisible(removed.send, removed.store)).toBe(true);

    const resent = await buildPausedScenario();
    const resendOp = 'send-after-pause';
    const destinationId = queueDestinationId(resent.inputId, true);
    resent.doc.getList('inputQueue').delete(0, 1);
    resent.doc.getMap('inputQueueClaims').set(resent.pausedRev, resendOp);
    resent.doc.getMap('inputQueueHeads').set(resent.inputId, resendOp);
    resent.doc.getMap('inputQueueReceipts').set(resendOp, {
      operationId: resendOp,
      action: 'send',
      state: 'queue_consumed',
      fingerprint: 'd'.repeat(64),
      sourceFingerprint: resent.pausedFp,
      sourceRevisionId: resent.pausedRev,
      inputId: resent.inputId,
      revisionId: resent.pausedRev,
      destinationId,
      delivery: { historyFingerprint: 'e'.repeat(64), phase: 'ready' },
    });
    await resent.owner.commands.appendTurn({
      id: destinationId,
      role: 'user',
      userId: resent.userId,
      timestamp: '2027-01-02T10:00:01.000Z',
      queueRevisionId: resent.pausedRev,
      items: [{ type: 'text', text: resent.taskText }],
      inputConfig: { prompt: resent.taskText },
    });
    resent.doc.commit();
    const release = await hydrateTurn(resent.store.history, destinationId);
    try {
      expect(ownerInputVisible(resent.send, resent.store)).toBe(true);
    } finally {
      release();
    }
  });

  it('does not deduplicate distinct enqueue inputs that share identical text content', async () => {
    const s = await buildPausedScenario();
    const secondId = 'p2-input-2';
    const secondSend = {
      ...prepareOwnerInput({
        ...s.send,
        id: secondId,
        owner: { operationId: 'enqueue:' + secondId },
        operation: undefined,
        entry: { ...s.send.entry, id: secondId },
      }),
      sequence: 2,
      persisted: true,
      inputState: 'confirmed' as const,
    };
    const items = projectedQueue(s.store.getState());
    const queuedTurnIds = indexQueuedTurnIds(items, sessionInputDocument(s.store.getState()));

    expect(selectPendingQueueSends([s.send, secondSend], s.sessionId, queuedTurnIds)).toEqual([
      secondSend,
    ]);
  });

  it('cleans up a paused enqueue row after restart without re-executing it', async () => {
    const s = await buildPausedScenario();
    const { runtime, pending: first } = s.makeRuntime();
    await acceptSessionUserTurn(runtime, s.sessionId, s.send.entry, { kind: 'queue' }, undefined, {
      task: s.taskText,
      userTurnId: s.inputId,
      acpSessionConfig: s.send.entry.inputConfig,
    });
    await when(first, () =>
      first.getSnapshot().some((r) => r.id === s.inputId && r.inputState === 'confirmed')
    );
    expect(s.requestCalls).toHaveLength(1);
    await first.dispose();

    const restored = s.makeRuntime().pending;
    await restored.resume?.();
    expect(restored.has(s.inputId)).toBe(true);
    const items = projectedQueue(s.store.getState());
    const queuedTurnIds = indexQueuedTurnIds(items, sessionInputDocument(s.store.getState()));
    expect(selectPendingQueueSends(restored.getSnapshot(), s.sessionId, queuedTurnIds)).toEqual([]);
    await restored.acknowledgeLanded?.([s.inputId]);
    expect(restored.getSnapshot()).toEqual([]);
    const storage = createSessionInputStorage(s.userId, s.workspaceId);
    try {
      expect(await storage.list()).toEqual([]);
    } finally {
      await storage.close();
    }
    expect(s.requestCalls).toHaveLength(1);
  });

  it('retains pre-existing outbox residuals when causal pause/remove evidence is missing or mismatched', async () => {
    const mismatchedSource = await buildPausedScenario();
    mismatchedSource.doc.getMap('inputQueueReceipts').set(mismatchedSource.pausedOp, {
      ...mismatchedSource.pausedReceipt,
      sourceRevisionId: 'qr1:' + 'f'.repeat(64),
    });
    mismatchedSource.doc.commit();
    expect(ownerInputVisible(mismatchedSource.send, mismatchedSource.store)).toBe(false);

    const missingRemoveReceipt = await buildPausedScenario();
    missingRemoveReceipt.doc.getList('inputQueue').delete(0, 1);
    missingRemoveReceipt.doc.getMap('inputQueueHeads').set(missingRemoveReceipt.inputId, 'gone-op');
    missingRemoveReceipt.doc.commit();
    expect(ownerInputVisible(missingRemoveReceipt.send, missingRemoveReceipt.store)).toBe(false);

    const missingPause = await buildPausedScenario();
    missingPause.doc.getMap('inputQueueReceipts').delete(missingPause.pausedOp);
    missingPause.doc.commit();
    expect(ownerInputVisible(missingPause.send, missingPause.store)).toBe(false);

    // Ensure acknowledgeLanded preserves the IndexedDB row when evidence is incomplete.
    const { runtime, pending: first } = missingPause.makeRuntime();
    await acceptSessionUserTurn(
      runtime,
      missingPause.sessionId,
      missingPause.send.entry,
      { kind: 'queue' },
      undefined,
      {
        task: missingPause.taskText,
        userTurnId: missingPause.inputId,
        acpSessionConfig: missingPause.send.entry.inputConfig,
      }
    );
    await when(first, () =>
      first.getSnapshot().some((r) => r.id === missingPause.inputId && r.inputState === 'confirmed')
    );
    expect(missingPause.requestCalls).toHaveLength(1);
    await first.dispose();

    const restored = missingPause.makeRuntime().pending;
    await restored.resume?.();
    await restored.acknowledgeLanded?.([missingPause.inputId]);
    expect(restored.has(missingPause.inputId)).toBe(true);
    const storage = createSessionInputStorage(missingPause.userId, missingPause.workspaceId);
    try {
      expect(await storage.list()).toHaveLength(1);
    } finally {
      await storage.close();
    }
    expect(missingPause.requestCalls).toHaveLength(1);
  });
});

describe('legacy loro offline conversation creation recovery', () => {
  const setupGlobals = () => {
    const fakeWindow = new EventTarget();
    const factory = new IDBFactory();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: () => Promise<unknown>
        ): Promise<unknown> => fn(),
      },
    });
    cleanup.push(() => {
      vi.unstubAllGlobals();
    });
    return { fakeWindow, factory };
  };

  const makeLoroCreationHarness = (opts: {
    factory: IDBFactory;
    workspaceId: string;
    accountId?: string;
    sessionId: PendingSessionSend['sessionId'];
    id: string;
    canonicalCloudDirectOnly?: boolean;
    onObserve?: () => Promise<void>;
    onAppend?: (entry: Record<string, unknown>) => Promise<void>;
    onGetDocMeta?: (roomId: string) => Promise<void>;
  }) => {
    const accountId = opts.accountId ?? 'source-user';
    const metaStore = new Map<string, Record<string, unknown>>();
    const historyTurns = new Map<string, Record<string, unknown>>();
    const humanInputReceipts: Record<string, { userId: string }> = {};
    const dispatchRpcCalls: string[] = [];
    const appendCalls: string[] = [];
    const readTurnCalls: string[] = [];
    const visibleIds = new Set<string>();
    const resources = createSessionSendResources();

    const transport: CanonicalWorkspaceInputTransport | null =
      opts.canonicalCloudDirectOnly === undefined
        ? null
        : {
            cloudDirectOnly: opts.canonicalCloudDirectOnly,
            submit: vi.fn(async () => 'accepted' as const),
            lookupReceipt: vi.fn(async () => 'unknown' as const),
            stopTurn: vi.fn(async () => 'applied' as const),
            stageAttachments: vi.fn(async () => undefined),
            cancelAttachmentStaging: vi.fn(async () => false),
          };
    setCanonicalWorkspaceTransportProvider(
      transport
        ? {
            createHistoryTransport: () => null,
            createInputTransport: (wsId) => (wsId === opts.workspaceId ? transport : null),
          }
        : null
    );
    cleanup.push(() => setCanonicalWorkspaceTransportProvider(null));

    const creationMeta = {
      id: opts.sessionId,
      machineId: 'target-machine',
      agentConfigId: 'agent-1',
      historyBackend: 'loro',
      userId: accountId,
      title: 'Offline legacy chat',
      project: { kind: 'local', localProjectId: 'proj-1' },
    } as unknown as NonNullable<PendingSessionSend['creation']>;

    const baseSend = send(opts.id, {
      workspaceId: opts.workspaceId,
      sessionId: opts.sessionId,
      userId: accountId,
    });
    const entry = {
      ...baseSend.entry,
      id: opts.id,
      userId: accountId,
      timestamp: '2027-01-02T14:19:50.000Z',
      inputConfig: {
        prompt: 'hello offline',
        inputBlocks: [{ type: 'text', text: 'hello offline' }],
      },
    };

    const makeRuntime = () =>
      ({
        workspaceId: opts.workspaceId,
        accountId,
        contentMode: 'plaintext',
        repo: {
          getDocMeta: async (roomId: string) => {
            await opts.onGetDocMeta?.(roomId);
            const meta = metaStore.get(roomId);
            return meta ? { meta } : undefined;
          },
          upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
            metaStore.set(roomId, { ...(metaStore.get(roomId) ?? {}), ...patch });
          },
        },
        writer: {
          upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
            metaStore.set(roomId, { ...(metaStore.get(roomId) ?? {}), ...patch });
          },
          appendSessionTurn: async (_sid: string, turn: Record<string, unknown>) => {
            await opts.onObserve?.();
            appendCalls.push(String(turn.id));
            await opts.onAppend?.(turn);
            historyTurns.set(String(turn.id), turn);
          },
        },
        sendResources: {
          ...resources,
          withSessionStore: async (
            _sid: PendingSessionSend['sessionId'],
            work: (store: unknown) => Promise<unknown>
          ) => {
            await opts.onObserve?.();
            return work({
              getState: () => ({ humanInputReceipts: { ...humanInputReceipts } }),
              setState: (updater: (draft: Record<string, unknown>) => void) => {
                const draft: Record<string, unknown> = {
                  humanInputReceipts: { ...humanInputReceipts },
                };
                updater(draft);
                Object.assign(
                  humanInputReceipts,
                  (draft.humanInputReceipts ?? {}) as Record<string, { userId: string }>
                );
              },
              waitUntilSynced: async () => undefined,
              sessionData: {
                history: {
                  readTurn: async (turnId: string) => {
                    readTurnCalls.push(turnId);
                    const found = historyTurns.get(turnId);
                    return found ? { state: 'ready', turn: found } : { state: 'missing' };
                  },
                  count: async () => historyTurns.size,
                  readDirectory: async () => [],
                },
                commands: {
                  appendTurn: async (turn: Record<string, unknown>) => {
                    appendCalls.push(String(turn.id));
                    await opts.onAppend?.(turn);
                    historyTurns.set(String(turn.id), turn);
                  },
                },
              },
            });
          },
        },
        requestSessionDispatchTurn: async (_machineId: string, args: { userTurnId: string }) => {
          dispatchRpcCalls.push(args.userTurnId);
          return { accepted: true };
        },
        requestSessionSteer: async () => ({ applied: false }),
      }) as unknown as WorkspaceRuntime;

    const createOwner = (runtime: WorkspaceRuntime, ownerAccountId = accountId) => {
      const inner = createWorkspaceAcceptedInputs({
        runtime,
        accountId: ownerAccountId,
        workspaceId: opts.workspaceId,
        idbFactory: opts.factory,
        visible: async (row) => visibleIds.has(row.id),
      });
      return {
        ...inner,
        has: (sendId: string) => inner.getSnapshot().some((item) => item.id === sendId),
        hasSession: (sid: PendingSessionSend['sessionId']) =>
          inner.getSnapshot().some((item) => item.sessionId === sid),
        ownsDelivery: (sendId: string, kind: PendingSessionSend['delivery']['kind']) =>
          inner.getSnapshot().some((item) => item.id === sendId && item.delivery.kind === kind),
      };
    };

    return {
      accountId,
      creationMeta,
      entry,
      metaStore,
      historyTurns,
      humanInputReceipts,
      dispatchRpcCalls,
      appendCalls,
      readTurnCalls,
      visibleIds,
      resources,
      transport,
      makeRuntime,
      createOwner,
    };
  };

  it('persists legacy loro offline creation on cloud_visibility_unavailable, shows unsent, and delivers once on reconnect', async () => {
    const { fakeWindow, factory } = setupGlobals();
    let offline = true;
    const sessionId = 'session-loro-offline-1' as PendingSessionSend['sessionId'];
    const id = '77777777-7777-4777-8777-777777777777';
    const h = makeLoroCreationHarness({
      factory,
      workspaceId: 'ws-loro-offline',
      sessionId,
      id,
      canonicalCloudDirectOnly: true,
      onObserve: async () => {
        if (offline) {
          throw Object.assign(new Error('cloud_visibility_unavailable'), { code: -32005 });
        }
      },
    });
    const runtime = h.makeRuntime();
    const owner = h.createOwner(runtime);
    runtime.pendingSends = owner;
    cleanup.push(async () => {
      await owner.dispose();
      await h.resources.dispose();
    });

    const outcome = await acceptSessionUserTurn(
      runtime,
      sessionId,
      h.entry,
      { kind: 'dispatch' },
      h.creationMeta
    );
    expect(outcome).toBe('pending');
    expect(h.metaStore.get(getSessionRoomId(sessionId))?.historyBackend).toBe('loro');

    await vi.waitFor(() => {
      const row = owner.getSnapshot().find((item) => item.id === id);
      expect(row?.persisted).toBe(true);
      expect(row?.inputState).toBe('unknown');
      expect(row?.error).toBe(
        'Not sent yet. It will be sent automatically once the connection is back.'
      );
    });
    expect(h.appendCalls).toEqual([]);
    expect(h.dispatchRpcCalls).toEqual([]);

    // Confirm durable storage uses isolated [workspaceId, 'loro'] compound scope (version 1).
    const storage = createSessionInputStorage(h.accountId, 'ws-loro-offline', factory);
    try {
      const rows = await storage.list();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.version).toBe(1);
      expect(rows[0]?.send.historyBackend).toBe('loro');
    } finally {
      await storage.close();
    }
    const rawKeys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const openReq = factory.open('lody-session-inputs-v1', 1);
      openReq.onerror = () => reject(openReq.error);
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction('inputs', 'readonly');
        const keysReq = tx.objectStore('inputs').getAllKeys();
        keysReq.onerror = () => reject(keysReq.error);
        keysReq.onsuccess = () => {
          db.close();
          resolve(keysReq.result);
        };
      };
    });
    expect(rawKeys).toEqual([[h.accountId, ['ws-loro-offline', 'loro'], id]]);

    offline = false;
    fakeWindow.dispatchEvent(new Event('online'));
    await vi.waitFor(() => {
      expect(h.appendCalls).toEqual([id]);
      expect(h.dispatchRpcCalls).toEqual([id]);
      expect(h.metaStore.get(getSessionRoomId(sessionId))?.latestUserMsgId).toBe(id);
      expect(h.humanInputReceipts[id]?.userId).toBe(h.accountId);
    });
    expect(h.readTurnCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.transport?.submit).not.toHaveBeenCalled();

    h.visibleIds.add(id);
    await owner.acknowledgeLanded?.([id]);
    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((item) => item.id === id)).toBeUndefined();
    });
    // No duplicate append even after visibility acknowledgement.
    expect(h.appendCalls).toEqual([id]);
  });

  it('survives restart without duplicating appendTurn when write committed before reply dropped', async () => {
    const { factory } = setupGlobals();
    let dropAfterAppend = true;
    const sessionId = 'session-loro-restart-1' as PendingSessionSend['sessionId'];
    const id = '88888888-8888-4888-8888-888888888888';
    const h = makeLoroCreationHarness({
      factory,
      workspaceId: 'ws-loro-restart',
      sessionId,
      id,
      canonicalCloudDirectOnly: true,
      onAppend: async () => {
        if (dropAfterAppend) {
          dropAfterAppend = false;
          // Simulate turn landing on remote engine before connection dropped.
          h.historyTurns.set(id, h.entry as unknown as Record<string, unknown>);
          throw Object.assign(new Error('cloud_visibility_unavailable'), { code: -32005 });
        }
      },
    });
    const firstRuntime = h.makeRuntime();
    const firstOwner = h.createOwner(firstRuntime);
    firstRuntime.pendingSends = firstOwner;

    await acceptSessionUserTurn(
      firstRuntime,
      sessionId,
      h.entry,
      { kind: 'dispatch' },
      h.creationMeta
    );
    await vi.waitFor(() => {
      expect(firstOwner.getSnapshot().find((item) => item.id === id)?.inputState).toBe('unknown');
    });
    expect(h.appendCalls).toEqual([id]);
    await firstOwner.dispose();

    // Simulate app restart with a fresh owner backed by the same IndexedDB.
    const secondRuntime = h.makeRuntime();
    const secondOwner = h.createOwner(secondRuntime);
    secondRuntime.pendingSends = secondOwner;
    cleanup.push(async () => {
      await secondOwner.dispose();
      await h.resources.dispose();
    });

    await secondOwner.resume?.();
    await vi.waitFor(() => {
      expect(h.dispatchRpcCalls).toEqual([id]);
      expect(h.metaStore.get(getSessionRoomId(sessionId))?.latestUserMsgId).toBe(id);
    });
    // Crucial: readTurn saw the committed turn, so appendTurn was NOT called a second time.
    expect(h.appendCalls).toEqual([id]);
    expect(h.historyTurns.size).toBe(1);
  });

  it.each([
    [
      'removed member (forbidden -32002)',
      () => Object.assign(new Error('native_doc_read_denied'), { code: -32002 }),
    ],
    ['plain native_doc_read_denied', () => new Error('native_doc_read_denied')],
    [
      'signed out (unauthorized -32006)',
      () => Object.assign(new Error('unauthorized'), { code: -32006 }),
    ],
    ['revoked device', () => new Error('e2ee_device_revoked')],
    ['member removed string', () => new Error('e2ee_member_removed')],
  ])('fails immediately without retrying on %s', async (_label, makeError) => {
    const { fakeWindow, factory } = setupGlobals();
    let observeCalls = 0;
    const sessionId =
      `session-loro-deny-${Math.random().toString(16).slice(2, 8)}` as PendingSessionSend['sessionId'];
    const id = '99999999-9999-4999-8999-999999999999';
    const h = makeLoroCreationHarness({
      factory,
      workspaceId: 'ws-loro-deny',
      sessionId,
      id,
      canonicalCloudDirectOnly: true,
      onObserve: async () => {
        observeCalls += 1;
        throw makeError();
      },
    });
    const runtime = h.makeRuntime();
    const owner = h.createOwner(runtime);
    runtime.pendingSends = owner;
    cleanup.push(async () => {
      await owner.dispose();
      await h.resources.dispose();
    });

    await acceptSessionUserTurn(runtime, sessionId, h.entry, { kind: 'dispatch' }, h.creationMeta);
    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((item) => item.id === id)?.inputState).toBe('failed');
    });
    const callsAfterFail = observeCalls;
    fakeWindow.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(observeCalls).toBe(callsAfterFail);
    expect(h.appendCalls).toEqual([]);
  });

  it('rejects immediately on switched account without retrying', async () => {
    const { fakeWindow, factory } = setupGlobals();
    const sessionId = 'session-loro-account-switch' as PendingSessionSend['sessionId'];
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const h = makeLoroCreationHarness({
      factory,
      workspaceId: 'ws-loro-account',
      accountId: 'account-a',
      sessionId,
      id,
      canonicalCloudDirectOnly: true,
    });
    const runtime = h.makeRuntime();
    // Owner is authenticated as a different account after switch.
    const owner = h.createOwner(runtime, 'account-b');
    runtime.pendingSends = owner;
    cleanup.push(async () => {
      await owner.dispose();
      await h.resources.dispose();
    });

    await acceptSessionUserTurn(runtime, sessionId, h.entry, { kind: 'dispatch' }, h.creationMeta);
    await vi.waitFor(() => {
      expect(owner.getSnapshot().find((item) => item.id === id)?.inputState).toBe('failed');
    });
    fakeWindow.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(h.appendCalls).toEqual([]);
    expect(h.dispatchRpcCalls).toEqual([]);
  });

  it('keeps legacy loro creation inline in local-canonical workspaces', async () => {
    const { factory } = setupGlobals();
    const sessionId = 'session-loro-local-canonical' as PendingSessionSend['sessionId'];
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const h = makeLoroCreationHarness({
      factory,
      workspaceId: 'ws-loro-local',
      sessionId,
      id,
      canonicalCloudDirectOnly: false,
    });
    const runtime = h.makeRuntime();
    const owner = h.createOwner(runtime);
    runtime.pendingSends = owner;
    cleanup.push(async () => {
      await owner.dispose();
      await h.resources.dispose();
    });

    const outcome = await acceptSessionUserTurn(
      runtime,
      sessionId,
      h.entry,
      { kind: 'dispatch' },
      h.creationMeta
    );
    expect(outcome).toBe('written');
    expect(h.appendCalls).toEqual([id]);
  });
});
