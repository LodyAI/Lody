import { requestFailureCode } from './e2ee-actionable-failure';
import { commitSessionState } from './session-store-commit';
import {
  getMachineRoomId,
  getSessionCancelRequestMarker,
  RoostCloudHistoryRequestError,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionHistoryStatusAwaitingStart,
  isSessionHistoryPendingForDispatch,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  machineSupportsSessionCancelPolicy,
  normalizeSessionTurnInputConfig,
  OPERATION_INBOX_PROTOCOL_VERSION,
  queuedInputEvidence,
  type MachineId,
  type MessageQueueItem,
  type SessionHistory,
  type SessionId,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import debug from 'debug';
import i18next from 'i18next';
import type { SessionDocDraft, WorkspaceRuntime } from '@/atoms/runtime';
import { QueueSignalError, SessionInputNotSentError } from './session-accepted-inputs';
import {
  EncryptedPrepareTimeout,
  isKnownMachineWithdrawal,
  type PreparedEncryptedDispatch,
} from './encrypted-dispatch-outcome';
import { throwIfSendAborted } from './session-send-resources';
import type { SessionHistoryReader } from '@lody/shared/session-data';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
} from '../providers/canonical-app-server-registry';

const log = debug('lody:session-send');

/**
 * What happens after the local write. `history` only appends; `queue` writes a
 * message-queue row instead; `dispatch` also activates the turn; `guide` offers
 * the `pending_apply` turn to the running assistant turn. An mq source selects
 * the legacy path at admission. Retries use the already chosen owner.
 */
export type SessionSendDelivery =
  | { kind: 'history' }
  | { kind: 'queue' }
  | { kind: 'dispatch'; interruptTurnId?: string; source?: 'mq' }
  | { kind: 'guide'; expectedTurnId: string; source?: 'mq' };

export type HistorySendDelivery = Exclude<SessionSendDelivery, { kind: 'queue' }>;

export type UserTurnSend = {
  sessionId: SessionId;
  /** `entry.id` is the user turn id; queue rows carry it as `userTurnId`. */
  entry: SessionHistory;
  delivery: SessionSendDelivery;
  /** New conversation metadata, written before the first turn. */
  creation?: SessionMeta;
  /** A message-queue row; written instead of a history turn. */
  queue?: Record<string, unknown>;
  /**
   * A composer edit of an existing row: `queue` replaces the fields of row
   * `cid` under the same message id instead of appending a new row.
   */
  queueReplace?: { cid: string; paused?: boolean; replaces?: string };
};

export type SessionSendRuntime = Pick<
  WorkspaceRuntime,
  'writer' | 'sendResources' | 'requestSessionDispatchTurn' | 'requestSessionSteer'
> & {
  repo: Pick<WorkspaceRuntime['repo'], 'getDocMeta'>;
} & Partial<
    Pick<
      WorkspaceRuntime,
      | 'workspaceId'
      | 'nativeEngine'
      | 'isMachineRpcUnreachable'
      | 'isLocalControlMachine'
      | 'contentMode'
      | 'prepareEncryptedDispatch'
      | 'attachmentToken'
      | 'requestSessionQueueOperation'
      | 'requestSessionCancel'
    >
  >;

/** Trusted human-send provenance, committed before history or queue activation. */
export async function persistHumanInputReceipt(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  entry: Pick<SessionHistory, 'id' | 'userId'>,
  signal?: AbortSignal
): Promise<void> {
  const userId = entry.userId?.trim();
  if (!userId) throw new Error('Human input requires an explicit user identity');
  await runtime.sendResources.withSessionStore(
    sessionId,
    async (store) => {
      if (store.getState().humanInputReceipts?.[entry.id]?.userId === userId) return;
      await commitSessionState(store, (draft: SessionDocDraft) => {
        draft.humanInputReceipts ??= {};
        draft.humanInputReceipts[entry.id] = { userId };
      });
    },
    signal
  );
}

const LATER_TURN_SCAN_PAGE = 64;

/** Maximum wait for Roost Streams upload ACK before skipping the fast-path dispatch RPC. */
export const ROOST_DISPATCH_UPLOAD_ACK_TIMEOUT_MS = 5_000;

export async function awaitRoostUploadAck(
  waitForUploadAck: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>,
  signal: AbortSignal | undefined,
  logContext?: string
): Promise<boolean> {
  let acked = false;
  try {
    acked = await waitForUploadAck(ROOST_DISPATCH_UPLOAD_ACK_TIMEOUT_MS, signal);
  } catch (error: unknown) {
    if (error instanceof RoostCloudHistoryRequestError) throw error;
    if (logContext) log('%s: %o', logContext, error);
  }
  throwIfSendAborted(signal);
  return acked;
}

export async function compareTurnOrderByScan(
  history: Pick<SessionHistoryReader, 'count' | 'readDirectory'>,
  a: string,
  b: string
): Promise<-1 | 0 | 1 | null> {
  if (a === b) return 0;
  let posA: number | undefined;
  let posB: number | undefined;
  for (let end = await history.count(); end > 0; end -= LATER_TURN_SCAN_PAGE) {
    const start = Math.max(0, end - LATER_TURN_SCAN_PAGE);
    const rows = await history.readDirectory(start, end);
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      const id = row?.turnId;
      const pos = row?.position ?? start + index;
      if (id === a && posA === undefined) posA = pos;
      if (id === b && posB === undefined) posB = pos;
      if (posA !== undefined && posB !== undefined) return posA < posB ? -1 : posA > posB ? 1 : 0;
    }
  }
  return null;
}

/**
 * Whether `laterId` sits after `turnId`, scanning back from the tail: the turn
 * met first is the later one. Activation compares a just-written turn with the
 * current watermark, both normally at the tail, so this reads one page instead
 * of the whole directory. When `compareTurnOrder` is available (Roost partial
 * replica), compare physical turn order directly; an absent `laterId` (`null`)
 * lets the new turn advance the watermark.
 */
async function isLaterTurn(
  history: Pick<
    SessionHistoryReader,
    'count' | 'readDirectory' | 'compareTurnOrder' | 'readLatestDirectoryPage' | 'readTurn'
  >,
  laterId: string,
  turnId: string
): Promise<boolean> {
  if (history.compareTurnOrder) {
    const order = await history.compareTurnOrder(laterId, turnId);
    if (order !== null) return order > 0;
    if (history.readLatestDirectoryPage) {
      const latestPage = await history.readLatestDirectoryPage(LATER_TURN_SCAN_PAGE);
      for (let index = latestPage.rows.length - 1; index >= 0; index -= 1) {
        const id = latestPage.rows[index]?.turnId;
        if (id === laterId) return true;
        if (id === turnId) return false;
      }
      return false;
    }
    const [laterRead, turnRead] = await Promise.all([
      history.readTurn(laterId),
      history.readTurn(turnId),
    ]);
    return laterRead.state === 'ready' && turnRead.state !== 'ready';
  }
  for (let end = await history.count(); end > 0; end -= LATER_TURN_SCAN_PAGE) {
    const rows = await history.readDirectory(Math.max(0, end - LATER_TURN_SCAN_PAGE), end);
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const id = rows[index]?.turnId;
      if (id === laterId) return true;
      if (id === turnId) return false;
    }
  }
  return false;
}

/**
 * Point the CLI's activation watermark at this turn unless a later local user
 * turn already owns it. The CLI dispatches pending/seen user turns from synced
 * history; this pointer only wakes its watcher.
 */
export async function activateUserTurn(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  turnId: string
): Promise<void> {
  const roomId = getSessionRoomId(sessionId);
  const found = await runtime.repo.getDocMeta(roomId);
  const meta = found?.meta as SessionMeta | undefined;
  // Archived conversations keep their history but never launch work.
  if (isLoroRepoDocDeleted(found) || meta?.isArchived) return;
  const latest = meta?.latestUserMsgId;
  if (latest === turnId) return;
  if (latest) {
    const newer = await runtime.sendResources.withSessionStore(sessionId, (store) =>
      isLaterTurn(store.sessionData.history, latest, turnId)
    );
    if (newer) return;
  }
  await runtime.writer.upsertDocMeta(roomId, { latestUserMsgId: turnId } as Partial<SessionMeta>);
}

const E2EE_SEALING_HELD_RE =
  /^(?:e2ee_)?(?:sealing[-_]held|key[-_]pending|keys?[-_]unavailable|key[-_]update[-_]required)(?::|$)/;
const E2EE_NOT_READY_RE =
  /^(?:e2ee_)?(?:identity[-_]pending|waiting[-_]for[-_]key|runtime[-_]unavailable|approval[-_]required|epoch[-_]mismatch|stale[-_]epoch)(?::|$)/;
const E2EE_REVOKED_RE = /^(?:e2ee_)?(?:revoked|unauthorized|device[-_]revoked|member[-_]removed)$/;
const E2EE_UPGRADE_REQUIRED_RE = /^(?:e2ee_)?upgrade[-_]required$/;

/** Maps E2EE key/permission/lifecycle send failures to actionable localized message keys. */
export function e2eeSendErrorKey(error: unknown): string | undefined {
  if (isKnownMachineWithdrawal(error)) return 'e2ee.machineSharing.issue.notShared';
  const code =
    requestFailureCode(error) ??
    (error instanceof Error
      ? /(?:^|:\s*)((?:e2ee_)?(?:sealing[-_]held|key[-_]pending|keys?[-_]unavailable|key[-_]update[-_]required)(?::[^\s]*)?)\s*$/i.exec(
          error.message
        )?.[1]
      : typeof error === 'string'
        ? error.trim()
        : undefined);
  if (
    code === 'e2ee_rpc_prepare_timeout' ||
    (error instanceof Error && error.name === 'AbortError')
  )
    return 'sessions.sendError.e2eeTimeout';
  if (E2EE_SEALING_HELD_RE.test(code ?? '')) return 'sessions.sendError.e2eeSealingHeld';
  if (E2EE_NOT_READY_RE.test(code ?? '')) return 'sessions.sendError.e2eeNotReady';
  if (E2EE_REVOKED_RE.test(code ?? '')) return 'sessions.sendError.e2eeRevoked';
  if (E2EE_UPGRADE_REQUIRED_RE.test(code ?? '')) return 'sessions.sendError.e2eeUpgradeRequired';
  return undefined;
}

/**
 * The local accept boundary: creation metadata, then the turn (or queue row),
 * then activation, as local commits on the live document. Repo persistence and
 * transport upload run independently; unrelated dirty documents must not delay dispatch.
 */
export async function writeUserTurn(
  runtime: SessionSendRuntime,
  send: UserTurnSend,
  signal?: AbortSignal
): Promise<void> {
  // Encrypted machines start only content whose signed intent was written with it in
  // the same commit (owner decision 2026-11-10), so the intent is signed first.
  try {
    const e2eeIntent =
      runtime.contentMode === 'e2ee'
        ? await prepareSignedIntent(runtime, send.sessionId, {
            ...send.entry,
            machineId: send.creation?.machineId as MachineId | undefined,
            signal,
          })
        : undefined;
    await prepareUserTurnWrite(runtime, send, signal);
    await persistHumanInputReceipt(runtime, send.sessionId, send.entry, signal);
    throwIfSendAborted(signal);
    if (send.queue && send.queueReplace) {
      await replaceEditedQueueRow(runtime, send.sessionId, send.queueReplace.cid, {
        ...send.queue,
        ...(e2eeIntent ? { e2eeIntent } : {}),
      });
    } else if (send.queue) {
      try {
        await runtime.writer.enqueueSessionMessage(
          send.sessionId,
          e2eeIntent ? { ...send.queue, e2eeIntent } : send.queue
        );
      } catch (error) {
        // A committed signed row can run, so a failed signal still means the send happened.
        if (!e2eeIntent || !(error instanceof QueueSignalError)) throw error;
        log(
          'queue signal failed after %s/%s was written: %o',
          send.sessionId,
          send.entry.id,
          error
        );
      }
    } else
      await runtime.writer.appendSessionTurn(
        send.sessionId,
        e2eeIntent ? { ...send.entry, e2eeIntent } : send.entry
      );
    if (send.delivery.kind === 'dispatch')
      await activateUserTurn(runtime, send.sessionId, send.entry.id);
  } catch (error) {
    if (runtime.contentMode === 'e2ee' && !(error instanceof SessionInputNotSentError)) {
      const key = e2eeSendErrorKey(error);
      if (key === 'sessions.sendError.e2eeSealingHeld') {
        throw new SessionInputNotSentError(i18next.t(key));
      }
    }
    throw error;
  }
}

/** The edited row may have been sent or deleted while its attachments prepared. */
export class QueueEditTargetGoneError extends SessionInputNotSentError {}

async function replaceEditedQueueRow(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  cid: string,
  patch: Record<string, unknown>
): Promise<void> {
  const present = await runtime.sendResources.withSessionStore(sessionId, (store) =>
    ((store.getState().mq ?? []) as MessageQueueItem[]).some((item) => item.$cid === cid)
  );
  if (!present)
    throw new QueueEditTargetGoneError(
      i18next.t(
        'sessions.messageQueue.editTargetGone',
        'This message was already sent or removed, so the edit was not saved.'
      )
    );
  await runtime.writer.updateSessionMessage(sessionId, cid, patch);
}

/** How long an encrypted send waits for its signed intent past the shared preparation deadline. */
export const QUEUED_ORIGINAL_DEADLINE_MS = 10_000;

async function awaitQueuedOriginal(
  prepare: Promise<PreparedEncryptedDispatch>,
  signal?: AbortSignal
): Promise<PreparedEncryptedDispatch> {
  const answer = prepare.catch((error: unknown) => {
    if (error instanceof EncryptedPrepareTimeout) return error.late;
    throw error;
  });
  // A late answer stays observed after this send stops waiting; a retry reuses the original.
  answer.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('e2ee_rpc_prepare_timeout')),
      QUEUED_ORIGINAL_DEADLINE_MS
    );
    onAbort = () => reject(new Error('e2ee_rpc_prepare_aborted'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([answer, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** An input with no signed intent cannot start, so an unsigned input is not sent at all. */
export async function prepareSignedIntent(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  input: Pick<SessionHistory, 'id' | 'userId' | 'timestamp' | 'inputConfig'> & {
    machineId?: MachineId;
    signal?: AbortSignal;
  }
): Promise<string> {
  const notSent = (key: string) => new SessionInputNotSentError(i18next.t(key));
  const inputConfig = normalizeSessionTurnInputConfig(input.inputConfig);
  const userId = input.userId?.trim();
  const machineId = input.machineId ?? (await readMachineId(runtime, sessionId));
  if (!runtime.prepareEncryptedDispatch || !machineId || !inputConfig || !userId)
    throw notSent('sessions.sendError');
  if (!input.timestamp) throw notSent('sessions.sendError');
  try {
    const prepared = await awaitQueuedOriginal(
      runtime.prepareEncryptedDispatch(machineId, {
        sessionId,
        userTurnId: input.id,
        userId,
        timestamp: input.timestamp,
        inputConfig,
      }),
      input.signal
    );
    if (!prepared.original.e2eeIntent) throw new Error('e2ee_intent_missing');
    return prepared.original.e2eeIntent;
  } catch (error) {
    throw notSent(e2eeSendErrorKey(error) ?? 'sessions.sendError');
  }
}

/** Writes a queue edit; a changed input is signed again under the same message ID. */
export async function replaceQueueItem(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  cid: string,
  current: MessageQueueItem,
  next: MessageQueueItem
): Promise<void> {
  const sealed = await sealEditedQueueItem(runtime, sessionId, current, next);
  // Replaying the whole snapshot to acquire or renew an editing lock would
  // restore stale content if another device saved an edit in the meantime.
  const patch = Object.fromEntries(
    Object.entries(sealed).filter(
      ([key, value]) => key !== '$cid' && !Object.is(current[key as keyof MessageQueueItem], value)
    )
  );
  await runtime.writer.updateSessionMessage(sessionId, cid, patch);
}

/**
 * An encrypted edit that changes what runs keeps the queue item's message ID and is
 * signed again by the editor, who then runs it (owner decision 2026-11-10). A machine
 * that already started the old content refuses the new one. Editing flags keep the
 * existing signature.
 */
export async function sealEditedQueueItem(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  current: MessageQueueItem,
  next: MessageQueueItem
): Promise<MessageQueueItem> {
  if (
    runtime.contentMode !== 'e2ee' ||
    queuedInputEvidence(current.acpSessionConfig) === queuedInputEvidence(next.acpSessionConfig)
  )
    return next;
  const userTurnId = next.userTurnId ?? current.userTurnId;
  if (!userTurnId) throw new SessionInputNotSentError(i18next.t('sessions.sendError'));
  const e2eeIntent = await prepareSignedIntent(runtime, sessionId, {
    id: userTurnId,
    userId: next.userId,
    timestamp: next.timestamp,
    inputConfig: next.acpSessionConfig as SessionHistory['inputConfig'],
  });
  return { ...next, userTurnId, e2eeIntent };
}

/** Only local control metadata; this does not write history or start execution. */
export async function prepareUserTurnWrite(
  runtime: SessionSendRuntime,
  send: UserTurnSend,
  signal?: AbortSignal
): Promise<void> {
  const { sessionId } = send;
  const roomId = getSessionRoomId(sessionId);
  const found = await runtime.repo.getDocMeta(roomId);
  if (isLoroRepoDocDeleted(found)) throw new Error('Target conversation was deleted');
  const meta = found?.meta as SessionMeta | undefined;
  throwIfSendAborted(signal);
  if (send.creation) {
    // Target routing resolves the owning machine from this metadata, so it
    // precedes the turn. Only absent fields are written; later edits win.
    const patch = Object.fromEntries(
      Object.entries(send.creation).filter(
        ([key]) =>
          (!sessionId.startsWith('ps1_') || !['title', 'titleSource'].includes(key)) &&
          (!meta || !(key in meta))
      )
    );
    if (Object.keys(patch).length) await runtime.writer.upsertDocMeta(roomId, patch);
  } else if (!meta?.id) {
    throw new Error('Target conversation is no longer available');
  }
}

async function readUserTurn(runtime: SessionSendRuntime, sessionId: SessionId, turnId: string) {
  return runtime.sendResources.withSessionStore(sessionId, async (store) => {
    const read = await store.sessionData.history.readTurn(turnId);
    return read.state === 'ready' && read.turn.role === 'user' ? read.turn : undefined;
  });
}

async function readMachineId(runtime: SessionSendRuntime, sessionId: SessionId) {
  const existing = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
  if (isLoroRepoDocDeleted(existing)) return null;
  return ((existing?.meta as SessionMeta | undefined)?.machineId as MachineId | undefined) ?? null;
}

/**
 * Best-effort `session/dispatch-turn` fast path for a locally written turn.
 * The persisted turn and activation pointer are what the CLI dispatches from;
 * an RPC failure is logged, never a send failure.
 */
export async function dispatchUserTurn(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  userTurnId: string,
  options?: {
    entry?: SessionHistory;
    inputConfig?: SessionTurnInputConfig;
    machineId?: MachineId | null;
    /** Skip re-persisting the human-input receipt when `writeUserTurn` just persisted it. */
    receiptPersisted?: boolean;
    onAccepted?: () => void;
    /**
     * Present for direct browser Roost writes: wait for Streams upload ACK
     * before firing fast-path `session/dispatch-turn` RPC; if upload ACK times
     * out or browser is offline, skip RPC and rely on `latestUserMsgId`.
     */
    waitForUploadAck?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
    signal?: AbortSignal;
  }
): Promise<void> {
  const entry = options?.entry ?? (await readUserTurn(runtime, sessionId, userTurnId));
  const inputConfig = options?.inputConfig ?? normalizeSessionTurnInputConfig(entry?.inputConfig);
  const userId = entry?.userId?.trim();
  const timestamp = entry?.timestamp;
  if (userId && !options?.receiptPersisted) {
    await persistHumanInputReceipt(runtime, sessionId, { id: userTurnId, userId });
  }
  let allowPlaintextFastPath = true;
  if (options?.waitForUploadAck) {
    allowPlaintextFastPath = await awaitRoostUploadAck(
      options.waitForUploadAck,
      options.signal,
      `roost upload ack wait failed for ${sessionId}/${userTurnId}`
    );
    if (!allowPlaintextFastPath) {
      log(
        'skipping fast-path dispatch RPC for %s/%s; Streams upload not yet ACKed',
        sessionId,
        userTurnId
      );
    }
  } else {
    void runtime.sendResources
      .withSessionStore(sessionId, (store, signal) => store.waitUntilSynced(signal))
      .catch((error: unknown) => {
        log(
          'session doc sync after dispatch request failed for %s/%s: %o',
          sessionId,
          userTurnId,
          error
        );
      });
  }
  const machineId = options?.machineId ?? (await readMachineId(runtime, sessionId));
  throwIfSendAborted(options?.signal);
  let rpc: Promise<boolean> = Promise.resolve(false);
  // Local encrypted execution already consumes the signed turn and activation.
  // A redundant remote dispatch can block the machine's feature RPC stream.
  if (
    !sessionId.startsWith('ps1_') &&
    !options?.waitForUploadAck &&
    runtime.contentMode === 'e2ee' &&
    runtime.prepareEncryptedDispatch &&
    machineId &&
    !runtime.isLocalControlMachine?.(machineId) &&
    inputConfig &&
    userId &&
    timestamp
  ) {
    const send = (prepared: PreparedEncryptedDispatch) =>
      prepared.send().then(
        (response) => {
          if (response?.accepted) options?.onAccepted?.();
          return response?.accepted ?? false;
        },
        () => false
      );
    const unavailable = () => {
      log('Encrypted dispatch acceleration unavailable for %s/%s', sessionId, userTurnId);
      return false;
    };
    try {
      const prepared = await runtime.prepareEncryptedDispatch(machineId, {
        sessionId,
        userTurnId,
        userId,
        timestamp,
        inputConfig,
      });
      rpc = send(prepared);
    } catch (error) {
      // Preparation failure cannot remove or delay durable activation. A host
      // that answers after the deadline still accelerates the activated turn.
      rpc =
        error instanceof EncryptedPrepareTimeout
          ? error.late
              .then(async (prepared) => {
                const current = await readUserTurn(runtime, sessionId, userTurnId);
                // Durable activation may already be processing; it is still dispatchable.
                // The receiver deduplicates this turn id; cancellation stops the late send.
                if (!isSessionHistoryPendingForDispatch(current)) return false;
                return send(prepared);
              })
              .catch(unavailable)
          : Promise.resolve(unavailable());
    }
  }
  if (
    allowPlaintextFastPath &&
    runtime.contentMode !== 'e2ee' &&
    machineId &&
    inputConfig &&
    userId &&
    timestamp
  ) {
    const rpcArgs = { sessionId, userTurnId, userId, timestamp, inputConfig };
    // Attachments ride as references, so payloads are normally small; skip the
    // fast path for pathological sizes rather than risk an oversized append.
    let oversized = true;
    try {
      oversized = JSON.stringify(rpcArgs).length > 256 * 1024;
    } catch {
      /* unserializable input stays on the synced path */
    }
    if (!oversized)
      rpc = runtime.requestSessionDispatchTurn(machineId, rpcArgs).then(
        (response) => {
          if (response?.accepted) {
            options?.onAccepted?.();
            return true;
          }
          log(
            'dispatch-turn rpc not accepted for %s/%s: %s',
            sessionId,
            userTurnId,
            response
              ? `${response.disposition}${response.error ? `: ${response.error}` : ''}`
              : 'timeout'
          );
          return false;
        },
        (error: unknown) => {
          log('dispatch-turn rpc threw for %s/%s: %o', sessionId, userTurnId, error);
          return false;
        }
      );
  }
  try {
    await activateUserTurn(runtime, sessionId, userTurnId);
  } catch (error) {
    // A turn the fast path already delivered is running; reporting a failed
    // send would invite a duplicate resend.
    if (!(await rpc)) throw error;
    console.warn('Activation write failed after dispatch fast-path delivery', {
      sessionId,
      userTurnId,
      error,
    });
  }
  await rpc;
}

/** Turn a guide the daemon provably never applied into an ordinary follow-up. */
async function promoteGuideToFollowUp(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  userTurnId: string,
  options: { inputConfig: SessionTurnInputConfig; machineId: MachineId }
): Promise<void> {
  const promoted = await runtime.sendResources.withSessionStore(sessionId, async (store) => {
    const changed =
      (
        await store.sessionData.commands.applyHistoryAction({
          kind: 'user-status',
          turnId: userTurnId,
          status: 'pending',
          onlyPendingApply: true,
        })
      ).matched ?? false;
    if (changed) return true;
    // The CLI may already have promoted it; auto-read can mark that `seen`.
    const read = await store.sessionData.history.readTurn(userTurnId);
    return (
      read.state === 'ready' &&
      read.turn.role === 'user' &&
      isSessionHistoryStatusAwaitingStart(read.turn.status)
    );
  });
  // A started, terminal or removed turn is not repairable.
  if (!promoted) return;
  await dispatchUserTurn(runtime, sessionId, userTurnId, options);
}

/**
 * Offer a locally written `pending_apply` turn to the running assistant turn.
 * Resolves whether the daemon applied it. Only proven non-delivery turns it
 * into a follow-up; an uncertain answer leaves the turn alone, because a
 * replay could run the input twice.
 */
export async function steerUserTurn(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  expectedTurnId: string,
  userTurnId: string,
  options?: {
    machineId?: MachineId | null;
    onApplied?: () => void;
    entry?: SessionHistory;
    waitForUploadAck?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
    signal?: AbortSignal;
  }
): Promise<boolean> {
  const ackAbort = new AbortController();
  const onParentAbort = () => ackAbort.abort();
  if (options?.signal?.aborted) ackAbort.abort();
  else options?.signal?.addEventListener('abort', onParentAbort, { once: true });
  let fatalUploadError: RoostCloudHistoryRequestError | undefined;
  const uploadAckPromise = options?.waitForUploadAck
    ? options.waitForUploadAck(ROOST_DISPATCH_UPLOAD_ACK_TIMEOUT_MS, ackAbort.signal)
    : undefined;
  void uploadAckPromise?.then(
    () => {},
    (error) => {
      if (error instanceof RoostCloudHistoryRequestError) {
        fatalUploadError = error;
      }
    }
  );
  const throwSettledFatalUploadError = async (): Promise<void> => {
    if (!uploadAckPromise) return;
    await Promise.resolve();
    if (fatalUploadError) throw fatalUploadError;
  };
  try {
    const entry = (await readUserTurn(runtime, sessionId, userTurnId)) ?? options?.entry;
    const inputConfig = normalizeSessionTurnInputConfig(entry?.inputConfig);
    const userId = entry?.userId?.trim();
    const existing = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta = isLoroRepoDocDeleted(existing)
      ? undefined
      : (existing?.meta as SessionMeta | undefined);
    const machineId = options?.machineId ?? (meta?.machineId as MachineId | undefined) ?? null;
    const isRoost = meta?.historyBackend === 'roost';
    throwIfSendAborted(options?.signal);
    if (!entry || !inputConfig || !userId || !machineId) {
      await throwSettledFatalUploadError();
      return false;
    }
    if (runtime.isMachineRpcUnreachable?.(machineId)) {
      // Roost steer turns stay `pending_apply` when undelivered; only the
      // execution machine owns steer state transitions (never auto-promote).
      if (isRoost) {
        await throwSettledFatalUploadError();
        return false;
      }
      // The request is never sent, so it provably cannot have been applied.
      await promoteGuideToFollowUp(runtime, sessionId, userTurnId, { inputConfig, machineId });
      return false;
    }
    // The steer RPC carries the entire input. Use the already signed turn
    // as a follow-up, through the protected history and activation pointer.
    if (sessionId.startsWith('ps1_')) {
      await promoteGuideToFollowUp(runtime, sessionId, userTurnId, { inputConfig, machineId });
      return false;
    }
    const response = await runtime.requestSessionSteer(machineId, {
      sessionId,
      expectedTurnId,
      userTurnId,
      userId,
      timestamp: entry.timestamp,
      inputConfig,
    });
    if (response?.applied) {
      if (!isRoost) {
        await runtime.sendResources.withSessionStore(sessionId, (store) =>
          store.sessionData.commands.applyHistoryAction({
            kind: 'user-status',
            turnId: userTurnId,
            status: 'processing',
            deliveredSteer: true,
            onlyPendingApply: true,
          })
        );
      }
      options?.onApplied?.();
      return true;
    }
    if (isRoost) {
      await throwSettledFatalUploadError();
      return false;
    }
    if (
      !response?.recoveryOwned &&
      (response?.disposition === 'no-active-turn' ||
        response?.disposition === 'promotion-failed' ||
        response?.disposition === 'unsupported')
    ) {
      await promoteGuideToFollowUp(runtime, sessionId, userTurnId, { inputConfig, machineId });
      log('steer became an ordinary follow-up for %s/%s', sessionId, userTurnId);
      return false;
    }
    // `recoveryOwned`: the daemon requeues or settles the turn itself. Anything
    // else (delivery-unknown, timeout, transport error) is uncertain: leave the
    // turn as the daemon last wrote it.
    if (!response?.recoveryOwned)
      console.warn('Guide outcome is uncertain; the turn is left as written', {
        sessionId,
        userTurnId,
        disposition: response?.disposition ?? 'timeout',
      });
    return false;
  } finally {
    ackAbort.abort();
    options?.signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Cancel an active turn with explicit `stop` (pauses drafts and Inbox) or
 * `interrupt` (leaves queued input eligible to run next) semantics.
 *
 * Invariants:
 * - Never writes a raw `lastCanceledTurn` marker for `interrupt` on daemons
 *   lacking `sessionCancelPolicy` (older daemons treat raw markers as Stop).
 * - Awaits local commits only, never `repo.flush()`.
 */
export async function cancelSessionTurn(
  runtime: SessionSendRuntime,
  sessionId: SessionId,
  turnId: string,
  options: { mode: 'stop' | 'interrupt'; machineId?: MachineId | null; confirm?: boolean }
): Promise<void> {
  const roomId = getSessionRoomId(sessionId);
  const existing = await runtime.repo.getDocMeta(roomId);
  if (isLoroRepoDocDeleted(existing)) return;
  const meta = existing?.meta as SessionMeta | undefined;
  const isInterrupt = options.mode === 'interrupt';
  let canonicalCloudStale = false;
  if (
    !isInterrupt &&
    meta?.historyBackend === 'roost' &&
    runtime.workspaceId &&
    runtime.contentMode !== 'e2ee'
  ) {
    const canonicalInput = getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(
      runtime.workspaceId
    );
    if (canonicalInput) {
      try {
        const outcome = await canonicalInput.stopTurn(sessionId, turnId);
        // A cloud `stale` means nothing was cancelled. The machine may still be running
        // the turn, so the regular cancel request below has to reach it.
        if (outcome === 'applied' || !canonicalInput.cloudDirectOnly) return;
        canonicalCloudStale = true;
      } catch (error) {
        if (!isCanonicalUnsupportedError(error)) {
          throw error;
        }
      }
    }
  }
  const resolvedMachineId = options.machineId ?? (meta?.machineId as MachineId | undefined);
  const machine = resolvedMachineId
    ? await runtime.repo.getDocMeta(getMachineRoomId(resolvedMachineId))
    : undefined;
  const supportsInbox = machineSupportsProtocolCapability(
    machine?.meta,
    MACHINE_PROTOCOL_CAPABILITIES.operationInbox,
    OPERATION_INBOX_PROTOCOL_VERSION
  );
  const cancelId = supportsInbox ? crypto.randomUUID() : undefined;
  const persistControlRequest = Boolean(
    cancelId && (!isInterrupt || machineSupportsSessionCancelPolicy(machine?.meta))
  );

  const requestCancel = () => {
    if (!resolvedMachineId || !runtime.requestSessionCancel) return;
    return runtime
      .requestSessionCancel(resolvedMachineId, sessionId, turnId, {
        timeoutMs: 2_000,
        ...(cancelId ? { cancelId } : {}),
        ...(isInterrupt && (supportsInbox || options.confirm) ? { pauseInbox: false } : {}),
      })
      .then((response) => {
        if (response && !response.success) {
          log(
            'session %s rpc failed for %s/%s: %s',
            options.mode,
            sessionId,
            turnId,
            response.error
          );
        }
        return response?.success === true;
      })
      .catch((error) => {
        log('session %s rpc threw for %s/%s: %o', options.mode, sessionId, turnId, error);
        return false;
      });
  };

  const nativeStop = runtime.nativeEngine && !isInterrupt;
  let fallbackCancelResult: Promise<boolean> | undefined = nativeStop ? undefined : requestCancel();
  if (!isInterrupt || persistControlRequest) {
    const updateControl = (draft: SessionDocDraft) => {
      if (!isInterrupt) {
        for (const item of draft.mq ?? []) item.paused = true;
      }
      if (persistControlRequest && cancelId) {
        draft.cancelRequest = {
          id: cancelId,
          turnId,
          // Mirror keeps optional keys present as undefined, which diffed data treats as absent.
          pauseInbox: isInterrupt ? false : undefined,
        };
      }
    };
    if (nativeStop) {
      // Stop releases the running turn. Let prior removals and the pause reach
      // the local engine first, but still try the RPC if that write fails.
      try {
        await runtime.sendResources.withSessionStore(sessionId, (store) =>
          commitSessionState(store, updateControl)
        );
      } finally {
        fallbackCancelResult = requestCancel();
      }
    } else {
      await runtime.sendResources.withSessionStore(sessionId, (store) =>
        store.setState(updateControl)
      );
    }
    await runtime.writer.upsertDocMeta(roomId, {
      lastCanceledTurn:
        persistControlRequest && cancelId ? getSessionCancelRequestMarker(cancelId) : turnId,
    } as Partial<SessionMeta>);
  }
  if (canonicalCloudStale && !(await fallbackCancelResult)) {
    const fallback = 'Stop was not confirmed. Check the machine and try stopping again.';
    throw new Error(i18next.t('sessions.stopError', fallback) || fallback);
  }
  if (isInterrupt && options.confirm && !(await fallbackCancelResult)) {
    const fallback =
      'Interrupt unconfirmed. Check the machine and retry if the message is still queued.';
    throw new Error(i18next.t('sessions.messageQueue.interruptUnconfirmed', fallback) || fallback);
  }
}

/** Delivery for a send that was held in memory until its attachments were ready. */
export async function deliverUserTurn(
  runtime: SessionSendRuntime,
  send: UserTurnSend & { targetMachineId?: MachineId | null },
  onGuideOutcome?: (
    sessionId: SessionId,
    userTurnId: string,
    expectedTurnId: string,
    applied: boolean | undefined
  ) => void,
  deliveryOptions?: {
    waitForUploadAck?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
    signal?: AbortSignal;
  }
): Promise<void> {
  if (send.delivery.kind === 'dispatch') {
    if (send.delivery.interruptTurnId) {
      await cancelSessionTurn(runtime, send.sessionId, send.delivery.interruptTurnId, {
        mode: 'interrupt',
        machineId: send.targetMachineId ?? null,
      });
    }
    await dispatchUserTurn(runtime, send.sessionId, send.entry.id, {
      entry: send.entry,
      machineId: send.targetMachineId ?? null,
      ...(deliveryOptions?.waitForUploadAck
        ? { waitForUploadAck: deliveryOptions.waitForUploadAck }
        : {}),
      ...(deliveryOptions?.signal ? { signal: deliveryOptions.signal } : {}),
    });
  } else if (send.delivery.kind === 'guide') {
    const { expectedTurnId } = send.delivery;
    onGuideOutcome?.(send.sessionId, send.entry.id, expectedTurnId, undefined);
    const applied = await steerUserTurn(runtime, send.sessionId, expectedTurnId, send.entry.id, {
      machineId: send.targetMachineId ?? null,
      entry: send.entry,
      ...(deliveryOptions?.waitForUploadAck
        ? { waitForUploadAck: deliveryOptions.waitForUploadAck }
        : {}),
      ...(deliveryOptions?.signal ? { signal: deliveryOptions.signal } : {}),
    });
    onGuideOutcome?.(send.sessionId, send.entry.id, expectedTurnId, applied);
  }
}
