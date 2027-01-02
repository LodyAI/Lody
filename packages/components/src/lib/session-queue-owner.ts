import {
  getMachineRoomId,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionQueueRevision,
  machineSupportsSessionInputOwnership,
  machineSupportsSessionQueueOperations,
  matchedSessionQueueResponse,
  queueDestinationId,
  queuedInputEvidence,
  sessionHostQueue,
  resolveSessionAuthoredText,
  hasSessionHostOffer,
  sessionInputEvidence,
  SessionQueueOperationSchema,
  SessionQueueReceiptSchema,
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

function storedReceipt(
  doc: SessionInputDocument,
  workspace: string,
  backend: 'roost' | 'loro',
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
  return proof?.receipt ?? null;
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

function parsePauseReceipt(
  doc: SessionInputDocument,
  inputId: string,
  operationId: string
): SessionQueueReceipt | undefined {
  const parsed = SessionQueueReceiptSchema.safeParse(
    doc.getMap('inputQueueReceipts').get(operationId)
  );
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (
    receipt.operationId !== operationId ||
    receipt.action !== 'pause' ||
    receipt.state !== 'accepted' ||
    receipt.inputId !== inputId ||
    !receipt.sourceRevisionId ||
    !receipt.revisionId
  )
    return undefined;
  return receipt;
}

/**
 * Follow durable host `pause` receipts forward from an enqueue revision so
 * Stop rewriting `row.revision_id` keeps recognizing the same input.
 */
export function followQueueRevisions(
  doc: SessionInputDocument,
  inputId: string,
  startRevision: string
): { revisions: Set<string>; paused: boolean; removed: boolean } {
  const revisions = new Set<string>([startRevision]);
  let current = startRevision;
  for (;;) {
    const next = parsePauseReceipt(doc, inputId, 'pause:' + current);
    if (!next || next.sourceRevisionId !== current || revisions.has(next.revisionId!)) break;
    current = next.revisionId!;
    revisions.add(current);
  }
  const headOp = doc.getMap('inputQueueHeads').get(inputId);
  let removed = false;
  if (typeof headOp === 'string') {
    const parsed = SessionQueueReceiptSchema.safeParse(
      doc.getMap('inputQueueReceipts').get(headOp)
    );
    if (
      parsed.success &&
      parsed.data.operationId === headOp &&
      parsed.data.action === 'remove' &&
      parsed.data.state === 'accepted' &&
      parsed.data.inputId === inputId &&
      parsed.data.revisionId &&
      revisions.has(parsed.data.revisionId)
    ) {
      removed = true;
    }
  }
  return { revisions, paused: revisions.size > 1, removed };
}

/**
 * Primitive snapshot key of causally linked pre-pause `sourceRevisionId`s for
 * live queue rows, so hooks avoid re-rendering on unrelated doc updates.
 */
export function pauseRevisionAliasesKey(
  items: readonly MessageQueueItem[],
  doc: SessionInputDocument
): string {
  const pairs: string[] = [];
  for (const [alias, item] of indexQueuedTurnIds(items, doc)) {
    if (alias !== item.$cid && alias !== item.userTurnId) pairs.push(`${alias}=${item.$cid}`);
  }
  return pairs.join('\n');
}

/**
 * Index live queue rows by `$cid`, `userTurnId`, and any causally linked
 * pre-pause `sourceRevisionId`s so pending rows hide after Stop pauses them.
 */
export function indexQueuedTurnIds(
  items: readonly MessageQueueItem[],
  doc?: SessionInputDocument
): Map<string, MessageQueueItem> {
  const rows = new Map<string, MessageQueueItem>();
  for (const item of items) {
    rows.set(item.$cid, item);
    if (item.userTurnId) rows.set(item.userTurnId, item);
    if (!doc || !item.paused || !item.userTurnId || !isSessionQueueRevision(item.$cid)) continue;
    const headOp = doc.getMap('inputQueueHeads').get(item.userTurnId);
    if (typeof headOp !== 'string') continue;
    const visited = new Set<string>([item.$cid]);
    let current = item.$cid;
    let op = headOp;
    for (;;) {
      const receipt = parsePauseReceipt(doc, item.userTurnId, op);
      if (!receipt || receipt.revisionId !== current || visited.has(receipt.sourceRevisionId!))
        break;
      const prior = receipt.sourceRevisionId!;
      visited.add(prior);
      rows.set(prior, item);
      current = prior;
      op = 'pause:' + current;
    }
  }
  return rows;
}

/** After acknowledgement a local body stays until this exact version can take its place. */
export function ownerInputVisible(send: PendingSessionSend, store: SessionDocStore): boolean {
  if (!send.owner && send.queueReplace && store.historyBackend === send.historyBackend) {
    // A legacy deletion can cover an older version with the same ID.
    // Only a readable copy of the edited input can replace the local one.
    const evidence = queuedInputEvidence(send.entry.inputConfig);
    if (!evidence) return false;
    const matches = (id: string) => {
      const index = store.history.indexOf(id);
      const turn = index < 0 ? undefined : store.history.turn(index);
      return (
        turn?.role === 'user' &&
        turn.id === id &&
        turn.userId === send.entry.userId &&
        queuedInputEvidence(turn.inputConfig) === evidence
      );
    };
    // A later pause can move delivery to the resend ID. A pre-pause
    // history entry cannot confirm an edit made after Stop.
    return (
      (!send.queueReplace.paused && matches(send.entry.id)) ||
      matches(queueDestinationId(send.entry.id, true))
    );
  }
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
  const proof = storedReceipt(doc, send.workspaceId, backend, op);
  const revision = proof?.revisionId;
  if (!revision || proof?.inputId !== send.entry.id || proof.state === 'rejected') return false;
  const chain =
    op.command.action === 'enqueue'
      ? followQueueRevisions(doc, proof.inputId, revision)
      : { revisions: new Set([revision]), paused: false, removed: false };
  if (chain.removed) return true;
  if (
    op.command.action !== 'dispatch' &&
    sessionHostQueue(doc).some(
      (row) =>
        chain.revisions.has(row.$cid) &&
        row.userTurnId === proof.inputId &&
        row.workspaceId === send.workspaceId &&
        row.sessionId === op.sessionId &&
        row.machineId === op.machineId &&
        row.userId === op.userId
    )
  )
    return true;
  const destinationIds = chain.paused
    ? [queueDestinationId(proof.inputId, true), proof.inputId]
    : [proof.inputId];
  for (const id of destinationIds) {
    const index = store.history.indexOf(id);
    const turn = index < 0 ? undefined : store.history.turn(index);
    if (
      turn &&
      turn.role === 'user' &&
      turn.userId === op.userId &&
      turn.id === id &&
      typeof turn.queueRevisionId === 'string' &&
      chain.revisions.has(turn.queueRevisionId) &&
      sessionInputEvidence(doc, turn.id, turn.queueRevisionId)
    )
      return true;
  }
  return false;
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
        if (proof === null) throw uncertain();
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
  // Both RPC transports match live replies. Only stored receipts need decoding here.
  if (!response) throw uncertain();
  const result = accepted(send, response.receipt);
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

// Capabilities can change during upload or while an input is offline. Resolve
// the current machine again at each admission, lookup and queue mutation.
export async function resolveInputOwner(
  runtime: SessionSendRuntime,
  meta: SessionMeta | undefined,
  accountId: WorkspaceRuntime['accountId'],
  direct: boolean
) {
  if (
    runtime.contentMode !== 'plaintext' ||
    !runtime.requestSessionQueueOperation ||
    !meta?.machineId ||
    meta.isArchived ||
    !meta.userId ||
    meta.userId !== accountId
  )
    return;
  const machine = await runtime.repo.getDocMeta(getMachineRoomId(meta.machineId));
  const supported = direct
    ? machineSupportsSessionInputOwnership
    : machineSupportsSessionQueueOperations;
  if (isLoroRepoDocDeleted(machine) || !supported(machine?.meta as MachineMeta | undefined)) return;
  return { machineId: meta.machineId, userId: meta.userId, backend: meta.historyBackend ?? 'loro' };
}

export async function chooseInputOwner(
  runtime: WorkspaceRuntime,
  meta: SessionMeta | undefined,
  send: Draft
) {
  const revision = send.queueReplace?.cid;
  const boundEdit = isSessionQueueRevision(revision);
  const target =
    runtime.pendingSends &&
    runtime.accountId === send.entry.userId &&
    !send.creation &&
    send.delivery.kind !== 'history' &&
    (send.delivery.kind === 'queue' || send.delivery.source !== 'mq') &&
    (!revision || boundEdit)
      ? await resolveInputOwner(runtime, meta, runtime.accountId, !send.queue)
      : undefined;
  if (!target) {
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
        (!a.ready && runtime.pendingSends?.canPrepareAttachmentsLocally?.(target.machineId))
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
    const found = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
    if (isLoroRepoDocDeleted(found)) throw unavailable();
    const target = await resolveInputOwner(
      runtime,
      found?.meta as SessionMeta | undefined,
      runtime.accountId,
      false
    );
    if (!target || !runtime.requestSessionQueueOperation) throw unavailable();
    const { machineId, userId, backend } = target;
    if (
      binding &&
      (binding.workspaceId !== runtime.workspaceId ||
        binding.entry.userId !== runtime.accountId ||
        binding.targetMachineId !== machineId ||
        binding.historyBackend !== backend)
    )
      throw unavailable();
    throwIfSendAborted(signal);
    const op = SessionQueueOperationSchema.parse({
      machineId,
      userId,
      sessionId,
      operationId: uuid(),
      command,
    });
    const response = await runtime.requestSessionQueueOperation(op, backend);
    throwIfSendAborted(signal);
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
  const destination = queueDestinationId(row.userTurnId, !!row.paused);
  if (result.inputId !== row.userTurnId || result.destinationId !== destination) throw uncertain();
  return result;
}
