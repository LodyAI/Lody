import { selectPendingQueueEdits, selectPendingQueueSends } from '../src/lib/session-send-status';
import vectors from '../../shared/src/session-input-vectors.json';
import {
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
  SESSION_INPUT_DATABASE,
  createSessionInputStorage,
} from '../src/lib/session-input-storage';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { initI18n } from '../src/i18n';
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
