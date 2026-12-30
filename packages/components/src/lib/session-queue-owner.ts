import {
  getMachineRoomId,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionQueueRevision,
  machineSupportsSessionInputOwnership,
  machineSupportsSessionQueueOperations,
  matchedSessionQueueResponse,
  sessionHostQueue,
  resolveSessionAuthoredText,
  hasSessionHostOffer,
  sessionInputEvidence,
  SessionQueueOperationSchema,
  type MachineMeta,
  type MessageQueueItem,
  type SessionId,
  type SessionInputDocument,
  type SessionMeta,
  type SessionQueueOperation,
  type SessionQueueReceipt,
} from '@lody/shared';
import { v4 as uuid } from 'uuid';
import i18next from 'i18next';
import type { SessionDocState, SessionDocStore, WorkspaceRuntime } from '@/atoms/runtime';
import type { PendingSessionSend } from './session-pending-sends';
import type { SessionSendRuntime } from './session-send-delivery';
import { throwIfSendAborted } from './session-send-resources';
import { SessionInputNotSentError } from './session-accepted-inputs';

type QueueAction = SessionQueueOperation['command'];
type Draft = Omit<PendingSessionSend, 'sequence' | 'error'>;
const unavailable = () => new SessionInputNotSentError(i18next.t('sessions.inputTargetChanged'));
const uncertain = () => new Error(i18next.t('sessions.inputOutcomeUnknown'));

// Both a renderer mirror and a main-process control snapshot have these
// roots. Read neither the raw history list nor any unhydrated history body.
type ControlRoots = Partial<
  Pick<
    SessionDocState,
    | 'inputQueue'
    | 'inputQueueHeads'
    | 'inputQueueClaims'
    | 'inputQueueReceipts'
    | 'inputQueueOffers'
  >
>;
export function sessionInputDocument(state: ControlRoots): SessionInputDocument {
  return {
    getMap(name) {
      const map = state[name as keyof ControlRoots];
      return {
        get(key: string) {
          return map && typeof map === 'object' && Object.hasOwn(map, key)
            ? Reflect.get(map, key)
            : undefined;
        },
      };
    },
    getList() {
      return { toJSON: () => (Array.isArray(state.inputQueue) ? state.inputQueue : []) };
    },
  };
}

export function projectedQueue(state: SessionDocState): MessageQueueItem[] {
  const legacy = (state.mq ?? []) as MessageQueueItem[];
  if (!state.inputQueue?.length) return legacy;
  const owned = sessionHostQueue(sessionInputDocument(state)).map(
    (row) =>
      ({
        ...row,
        userName: row.userName,
        project: undefined,
        operationId: undefined,
        author: undefined,
        e2eeIntent: undefined,
        // An atomic host row has no nested Mirror containers. Keep opaque
        // configuration intact until the normal read/edit boundary.
        acpSessionConfig: row.acpSessionConfig as MessageQueueItem['acpSessionConfig'],
        isEditing: row.isEditing || !!row.claim,
      }) satisfies MessageQueueItem
  );
  return [...legacy, ...owned];
}

export function projectSessionControls(state: SessionDocState): SessionDocState {
  return state.inputQueue?.length
    ? { ...state, mq: projectedQueue(state) as SessionDocState['mq'] }
    : state;
}

type Scope = {
  sessionId: SessionId;
  machineId: string;
  userId: string;
  backend: 'roost' | 'loro';
  workspaceId: string;
};
function inScope(scope: Scope, row: ReturnType<typeof sessionHostQueue>[number]) {
  return (
    scope.sessionId === row.sessionId &&
    scope.machineId === row.machineId &&
    scope.userId === row.userId &&
    scope.workspaceId === row.workspaceId
  );
}

function storedReceipt(
  doc: SessionInputDocument,
  workspace: string,
  backend: Scope['backend'],
  operation: SessionQueueOperation
) {
  const receipt = doc.getMap('inputQueueReceipts').get(operation.operationId);
  if (receipt === undefined) return;
  const proof = matchedSessionQueueResponse(
    { type: 'session/queue-operation_response', sessionId: operation.sessionId, receipt },
    workspace,
    backend,
    operation
  );
  if (!proof) throw uncertain();
  return proof.receipt;
}

function accepted(send: PendingSessionSend, r: SessionQueueReceipt) {
  if (r.state === 'rejected') throw unavailable();
  if (r.inputId !== send.entry.id) throw uncertain();
  return {
    status: 'accepted' as const,
    turnId: r.inputId,
    active: true,
    dispatchHandled: true,
  };
}

/** After acknowledgement a local body stays until this exact version can take its place. */
export function ownerInputVisible(send: PendingSessionSend, store: SessionDocStore): boolean {
  const op = send.operation;
  const backend = send.historyBackend;
  if (
    !op ||
    !backend ||
    store.historyBackend !== backend ||
    op.userId !== send.entry.userId ||
    op.sessionId !== send.sessionId ||
    op.machineId !== send.targetMachineId ||
    op.operationId !== send.owner?.operationId
  )
    return false;
  const doc = sessionInputDocument(store.getState());
  const raw = doc.getMap('inputQueueReceipts').get(op.operationId);
  const proof = matchedSessionQueueResponse(
    { type: 'session/queue-operation_response', sessionId: op.sessionId, receipt: raw },
    send.workspaceId,
    backend,
    op
  )?.receipt;
  const revision = proof?.revisionId;
  if (!revision || proof?.inputId !== send.entry.id || proof.state === 'rejected') return false;
  if (
    op.command.action !== 'dispatch' &&
    sessionHostQueue(doc).some(
      (row) =>
        row.$cid === revision &&
        row.userTurnId === proof.inputId &&
        inScope(
          {
            workspaceId: send.workspaceId,
            backend,
            sessionId: send.sessionId,
            userId: op.userId,
            machineId: op.machineId,
          },
          row
        )
    )
  )
    return true;
  const index = store.history.indexOf(proof.inputId);
  const turn = index < 0 ? undefined : store.history.turn(index);
  return (
    !!turn &&
    turn.role === 'user' &&
    turn.userId === op.userId &&
    turn.id === proof.inputId &&
    turn.queueRevisionId === revision &&
    !!sessionInputEvidence(doc, turn.id, revision)
  );
}

export function prepareOwnerInput<T extends Draft>(send: T): T {
  if (!send.owner || send.operation) return send;
  const { entry, delivery, queue, queueReplace, historyBackend: backend, owner } = send;
  const config = queue?.acpSessionConfig ?? entry.inputConfig;
  const cfg = config && typeof config === 'object' ? config : {};
  const authored = resolveSessionAuthoredText(entry.inputConfig ?? {});
  const task = typeof queue?.task === 'string' ? queue.task : authored;
  const prompt =
    'prompt' in cfg && typeof cfg.prompt === 'string'
      ? cfg.prompt
      : (entry.inputConfig?.prompt ?? (authored || task));
  const body = {
    task,
    ...(typeof queue?.userName === 'string' ? { userName: queue.userName } : {}),
    acpSessionConfig: { ...cfg, prompt },
  };
  const command = queueReplace
    ? { action: 'save', revisionId: queueReplace.cid, leaseId: owner.leaseId, body }
    : delivery.kind === 'queue'
      ? { action: 'enqueue', inputId: entry.id, body }
      : {
          action: 'dispatch',
          inputId: entry.id,
          historyBackend: backend,
          body,
          ...(delivery.kind === 'guide' ? { expectedTurnId: delivery.expectedTurnId } : {}),
        };
  // Freeze before IDB admission; no composer, target, Role or attachment
  // selection can participate in an identical storage retry.
  const result = SessionQueueOperationSchema.safeParse(
    JSON.parse(
      JSON.stringify({
        operationId: owner.operationId,
        userId: entry.userId,
        machineId: send.targetMachineId,
        sessionId: send.sessionId,
        command,
      })
    )
  );
  if (!result.success)
    throw new SessionInputNotSentError(i18next.t('sessions.inputOwnerNeedsUpdate'));
  return { ...send, operation: result.data };
}

export async function acceptOwnerInput(
  runtime: SessionSendRuntime,
  send: PendingSessionSend,
  signal: AbortSignal,
  inspect: boolean
) {
  const op = send.operation;
  const backend = send.historyBackend;
  if (
    !op ||
    !backend ||
    runtime.contentMode !== 'plaintext' ||
    !runtime.requestSessionQueueOperation
  )
    throw unavailable();
  throwIfSendAborted(signal);
  if (inspect) {
    return runtime.sendResources.withSessionStore(
      send.sessionId,
      (store) => {
        if (store.historyBackend !== backend) throw unavailable();
        const doc = sessionInputDocument(store.getState());
        const proof = storedReceipt(doc, send.workspaceId, backend, op);
        if (proof) return accepted(send, proof);
        if ('inputId' in op.command && hasSessionHostOffer(doc, op.command.inputId))
          throw uncertain();
        return { status: 'unobserved' as const };
      },
      signal
    );
  }
  const response = await runtime.requestSessionQueueOperation(op, backend);
  throwIfSendAborted(signal);
  const proof = matchedSessionQueueResponse(response, send.workspaceId, backend, op);
  if (!proof) throw uncertain();
  const result = accepted(send, proof.receipt);
  if (
    op.command.action === 'save' &&
    editLeases(runtime).get(op.command.revisionId) === op.command.leaseId
  )
    editLeases(runtime).delete(op.command.revisionId);
  return result;
}

// A visible lease from another window is not a capability to save or delete.
// The runtime owns local lease IDs and is retired on account/workspace change.
const leases = new WeakMap<WorkspaceRuntime['sendResources'], Map<string, string>>();
function editLeases(runtime: SessionSendRuntime) {
  let ids = leases.get(runtime.sendResources);
  if (!ids) {
    ids = new Map();
    leases.set(runtime.sendResources, ids);
  }
  return ids;
}

export async function chooseInputOwner(
  runtime: WorkspaceRuntime,
  meta: SessionMeta | undefined,
  send: Draft
) {
  const revision = send.queueReplace?.cid;
  const boundEdit = isSessionQueueRevision(revision);
  if (
    !runtime.pendingSends ||
    !runtime.requestSessionQueueOperation ||
    runtime.contentMode !== 'plaintext' ||
    !meta?.machineId ||
    runtime.accountId !== send.entry.userId ||
    !meta.userId ||
    meta.userId !== send.entry.userId ||
    send.creation ||
    meta.isArchived ||
    send.delivery.kind === 'history' ||
    (revision && !boundEdit)
  ) {
    if (boundEdit) throw unavailable();
    return;
  }
  const machine = await runtime.repo.getDocMeta(getMachineRoomId(meta.machineId));
  if (
    isLoroRepoDocDeleted(machine) ||
    !(send.queue ? machineSupportsSessionQueueOperations : machineSupportsSessionInputOwnership)(
      machine?.meta as MachineMeta | undefined
    )
  ) {
    if (boundEdit) throw unavailable();
    return;
  }
  if (boundEdit) {
    const leaseId = editLeases(runtime).get(revision);
    if (!leaseId) throw unavailable();
    return { operationId: uuid(), leaseId };
  }
  // The v1 host only accepts uploaded references. Keep device-local files
  // and non-human channels on their established route before admission.
  if (
    send.entry.e2eeIntent ||
    send.entry.inputConfig?.replyTo ||
    send.entry.inputConfig?._lodyAutomation ||
    send.attachments.some(
      (a) =>
        a.ready?.type === 'local_attachment' ||
        (!a.ready && runtime.pendingSends?.canPrepareAttachmentsLocally?.(meta.machineId!))
    ) ||
    send.entry.inputConfig?.inputBlocks?.some(
      (b) =>
        b.type === 'local_attachment' ||
        ((b.type === 'image' || b.type === 'file') && b.transport === 'local')
    )
  )
    return;
  if (send.queue) {
    const state = runtime.peekSessionStore?.(send.sessionId)?.getState();
    if (state?.mq?.length) {
      if (state.inputQueue?.length) throw unavailable();
      return;
    }
  }
  return { operationId: (send.queue ? 'enqueue:' : 'dispatch:') + send.entry.id };
}

type QueueRuntime = SessionSendRuntime &
  Pick<WorkspaceRuntime, 'waitForContentAdmission' | 'accountId'> & { workspaceId: string };
export async function renewHeldOwnerEdit(runtime: QueueRuntime, send: PendingSessionSend) {
  const leaseId = send.owner?.leaseId,
    revisionId = send.queueReplace?.cid;
  if (!leaseId || !revisionId || editLeases(runtime).get(revisionId) !== leaseId)
    throw unavailable();
  return commandForOwner(runtime, send.sessionId, { action: 'lock', leaseId, revisionId }, send);
}

async function commandForOwner(
  runtime: QueueRuntime,
  sessionId: SessionId,
  command: QueueAction,
  binding?: PendingSessionSend
) {
  return runtime.sendResources.run(async (signal) => {
    await runtime.waitForContentAdmission?.();
    throwIfSendAborted(signal);
    if (runtime.contentMode !== 'plaintext' || !runtime.requestSessionQueueOperation)
      throw unavailable();
    const found = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta = found?.meta as SessionMeta | undefined;
    if (
      isLoroRepoDocDeleted(found) ||
      !meta?.machineId ||
      !meta.userId ||
      meta.userId !== runtime.accountId ||
      meta.isArchived
    )
      throw unavailable();
    const machine = await runtime.repo.getDocMeta(getMachineRoomId(meta.machineId));
    if (
      isLoroRepoDocDeleted(machine) ||
      !machineSupportsSessionQueueOperations(machine?.meta as MachineMeta | undefined)
    )
      throw unavailable();
    const backend = meta.historyBackend === 'roost' ? 'roost' : 'loro';
    if (
      binding &&
      (binding.workspaceId !== runtime.workspaceId ||
        binding.entry.userId !== runtime.accountId ||
        binding.targetMachineId !== meta.machineId ||
        binding.historyBackend !== backend)
    )
      throw unavailable();
    throwIfSendAborted(signal);
    const op = SessionQueueOperationSchema.parse({
      machineId: meta.machineId,
      userId: meta.userId,
      sessionId,
      operationId: uuid(),
      command,
    });
    const result = await runtime.requestSessionQueueOperation(op, backend);
    throwIfSendAborted(signal);
    const response = matchedSessionQueueResponse(result, runtime.workspaceId, backend, op);
    if (!response) throw uncertain();
    if (response.receipt.state === 'rejected') throw unavailable();
    return response.receipt;
  });
}

export function hasOwnerLease(runtime: WorkspaceRuntime, revisionId: string) {
  return editLeases(runtime).has(revisionId);
}
export async function setOwnerEditing(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  revisionId: string,
  editing: boolean
) {
  const ids = editLeases(runtime);
  const leaseId = ids.get(revisionId) ?? (editing ? uuid() : undefined);
  if (!leaseId) throw unavailable();
  if (editing) ids.set(revisionId, leaseId);
  try {
    await commandForOwner(runtime, sessionId, {
      action: editing ? 'lock' : 'unlock',
      revisionId,
      leaseId,
    });
  } catch (error) {
    if (error instanceof SessionInputNotSentError && ids.get(revisionId) === leaseId)
      ids.delete(revisionId);
    throw error;
  }
  if (!editing && ids.get(revisionId) === leaseId) ids.delete(revisionId);
}
export async function removeOwnerRow(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  revisionId: string
) {
  const ids = editLeases(runtime);
  await commandForOwner(runtime, sessionId, {
    action: 'remove',
    revisionId,
    leaseId: ids.get(revisionId),
  });
  ids.delete(revisionId);
}
export async function orderOwnerRows(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  expected: string[],
  ordered: string[]
) {
  if (!expected.every(isSessionQueueRevision) || !ordered.every(isSessionQueueRevision))
    throw unavailable();
  await commandForOwner(runtime, sessionId, { action: 'reorder', expected, ordered });
}
export async function moveOwnerRow(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  row: MessageQueueItem,
  action: 'send' | 'steer' | 'interrupt',
  target?: string
) {
  const revisionId = row.$cid;
  if (!row.userTurnId || !isSessionQueueRevision(revisionId) || (!target && action !== 'send'))
    throw unavailable();
  const result = await commandForOwner(
    runtime,
    sessionId,
    action === 'send' ? { action, revisionId } : { action, revisionId, expectedTurnId: target! }
  );
  const destination = row.paused ? 'queue-resend:' + row.userTurnId : row.userTurnId;
  if (result.inputId !== row.userTurnId || result.destinationId !== destination) throw uncertain();
  return result;
}
