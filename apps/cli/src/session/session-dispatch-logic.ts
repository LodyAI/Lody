import { getImportFence, isMissingHistoryUserTurn } from '@lody/shared';
/**
 * Pure decision functions for session dispatch.
 *
 * These functions take a snapshot of all relevant state and return a decision —
 * no I/O, no side effects, trivially testable. The I/O shell in
 * {@link SessionDispatchWatcher} gathers snapshots, calls these functions, and
 * executes the returned actions.
 *
 * See the class-level doc on `SessionDispatchWatcher` for the full behavioral design.
 */
import {
  resolvePendingAcpFork,
  resolveResumableAcpSessionId,
  resolveSessionAcpIdentity,
  resolveSessionAcpTargetId as resolveDispatchAcpSessionId,
  extractPromptPreviewFromInputBlocks,
  historyItemsToInputBlocks,
  normalizeSessionInputBlocks,
  getLocalProjectHistoryProviderKey,
  getPendingUserTurnActivationId,
  hasPendingUserTurnActivation,
  getSessionCancelRequestMarker,
  isSessionCancelRequestMarker,
  type MachineId,
  type SessionHistoryInput,
  type SessionInputBlock,
  type SessionMeta,
} from '@lody/shared';
import type { SessionDispatchEntry } from './session-dispatch-history';

/** All state needed for a dispatch decision, gathered by the I/O shell. */
export type SessionDispatchSnapshot = {
  meta: SessionMeta;
  history: SessionHistoryInput[];
  /** True only when a user turn is currently owned by the execution service. */
  hasActiveTurn: boolean;
  /** True when the active turn is still creating/restoring its ACP session. */
  hasBlockingPendingCreate: boolean;
  /** True when an ACP session object can be reused for a follow-up turn. */
  hasReusableSession: boolean;
  /** True while edit-and-resend is replacing the durable history tail. */
  hasRewriteBarrier: boolean;
  /** True while this daemon owns an in-flight permission/question prompt for the session (including out-of-turn background continuations). */
  hasPendingPermissionRequest?: boolean;
  /** Present while the previous turn's release is unconfirmed; it still blocks successors. */
  releaseBlocked?: { reason: string };
};

/** Metadata and process-local signals that decide whether to open a Session Doc room. */
export type SessionWatchSnapshot = {
  meta: SessionMeta;
  hasUnprocessedCancelRequest: boolean;
  hasRpcTurnOffer: boolean;
  hasAccessRetry: boolean;
};

export function findLastHistoryEntry<T extends SessionDispatchEntry>(
  history: readonly T[],
  turnId: string
): T | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index];
    if (entry?.id === turnId) return entry;
  }
  return undefined;
}

// Ambiguous delivery must also stop automatic dispatch. Retrying it is a user decision.
export function isTerminalInputStatus(status: SessionDispatchEntry['status']): boolean {
  return (
    status === 'handled' ||
    status === 'failed' ||
    status === 'canceled' ||
    status === 'delivery_unknown'
  );
}

/**
 * Whether an activation can still be explained by history that has not synced.
 *
 * The meta pointers are an activation INDEX, not the truth, so they may disagree
 * with history — but exactly one disagreement is legitimate: the entry has not
 * arrived yet. Once it is here and terminal, waiting cannot change the answer.
 */
export function isActivationAwaitingHistory(
  history: readonly SessionDispatchEntry[],
  pendingUserTurnId: string
): boolean {
  const entry = findLastHistoryEntry(history, pendingUserTurnId);
  if (!entry || entry.role !== 'user') {
    return true;
  }
  return !isTerminalInputStatus(entry.status);
}

export type DispatchAction =
  | {
      type: 'noop';
      reason:
        | 'not-owned'
        | 'archived'
        | 'rewrite-barrier'
        | 'pending-create'
        | 'release-blocked'
        | 'active-session';
    }
  | { type: 'reset-stale-status'; statusType: string }
  | { type: 'no-dispatchable-turn' }
  | { type: 'dispatch'; mode: 'create' | 'continue'; turn: SessionHistoryInput };

export type CancelAction =
  | {
      type: 'noop';
      reason:
        | 'not-owned'
        | 'archived'
        | 'no-cancel-turn'
        | 'already-seen'
        | 'awaiting-cancel-request';
    }
  | { type: 'cancel'; turnId: string; cancelId?: string; policy: 'stop' | 'interrupt' };

export type DispatchTurnInput = {
  inputBlocks: SessionInputBlock[];
  prompt: string;
};

/**
 * Decide whether a session needs its history room joined.
 *
 * Session metadata is the durable activation index. History is intentionally
 * absent from this snapshot so startup remains O(metadata) even in workspaces
 * with thousands of historical sessions.
 */
export function shouldWatchSession(snapshot: SessionWatchSnapshot): boolean {
  const { meta, hasUnprocessedCancelRequest, hasRpcTurnOffer, hasAccessRetry } = snapshot;
  const statusType = meta.status?.type;

  if (
    statusType === 'running' ||
    statusType === 'initializing' ||
    statusType === 'requestPermission'
  ) {
    return true;
  }

  if (hasPendingUserTurnActivation(meta)) {
    return true;
  }
  if (Object.keys(meta.steerTurnStatuses ?? {}).length > 0) return true;

  if (
    Object.values(meta.queuePromotionLedger ?? {}).some(
      (record) => record.state !== 'queue_consumed'
    )
  ) {
    return true;
  }

  if ((meta.messageQueueUpdatedAt ?? 0) > (meta.messageQueueCheckedAt ?? 0)) {
    return true;
  }

  return hasUnprocessedCancelRequest || hasRpcTurnOffer || hasAccessRetry;
}

function getImportedAcpSourceAcpSessionId(meta: SessionMeta): string | undefined {
  const externalHistory = meta.externalHistory;
  return externalHistory?.sourceAcpSessionId;
}

function isImportedAcpReplayUserTurn(entry: SessionDispatchEntry, meta: SessionMeta): boolean {
  const provider = meta.externalHistory
    ? getLocalProjectHistoryProviderKey(meta.externalHistory.provider)
    : null;
  const sourceAcpSessionId = getImportedAcpSourceAcpSessionId(meta);
  return (
    !!provider &&
    !!sourceAcpSessionId &&
    entry.id.startsWith(`${provider}:${sourceAcpSessionId}:turn:`)
  );
}

/**
 * Given a snapshot of session state, determine what dispatch action to take.
 *
 * Decision tree (matches the class-level doc on SessionDispatchWatcher):
 *
 * 1. Guard: not owned / archived / active turn / pending create → noop
 * 2. Status is active but no active turn owner → reset-stale-status
 *    Status is active with an active turn owner → noop (active-session)
 * 3. Find dispatchable turn → dispatch(create) or dispatch(continue)
 *    No turn found → no-dispatchable-turn
 */
export function resolveSessionDispatchAction(
  snapshot: SessionDispatchSnapshot,
  machineId: MachineId,
  /** This daemon's workspace; input fenced by an import into it never runs. */
  workspaceId?: string
): DispatchAction {
  const {
    meta,
    history,
    hasActiveTurn,
    hasBlockingPendingCreate,
    hasReusableSession,
    hasRewriteBarrier,
  } = snapshot;

  if (!meta || meta.machineId !== machineId) {
    return { type: 'noop', reason: 'not-owned' };
  }
  if (meta.isArchived) {
    return { type: 'noop', reason: 'archived' };
  }
  if (hasRewriteBarrier) {
    return { type: 'noop', reason: 'rewrite-barrier' };
  }
  if (hasBlockingPendingCreate) {
    return { type: 'noop', reason: 'pending-create' };
  }
  if (snapshot.releaseBlocked) {
    return { type: 'noop', reason: 'release-blocked' };
  }
  if (hasActiveTurn) {
    return { type: 'noop', reason: 'active-session' };
  }

  const statusType = meta.status?.type;
  if (
    statusType === 'running' ||
    (statusType === 'requestPermission' && !snapshot.hasPendingPermissionRequest) ||
    statusType === 'initializing'
  ) {
    return { type: 'reset-stale-status', statusType };
  }

  const turn = findNextDispatchableUserTurn(history, meta, workspaceId);
  if (!turn) {
    return { type: 'no-dispatchable-turn' };
  }

  const mode =
    hasReusableSession || resolveSessionAcpIdentity(meta).kind !== 'none' ? 'continue' : 'create';
  return { type: 'dispatch', mode, turn };
}

/**
 * Given cancel-related state, determine whether to send a cancel request.
 *
 * The web client writes `meta.lastCanceledTurn` to request cancellation.
 * New markers name a control-document request; legacy values name a turn.
 * Metadata arriving first must wait for the matching control payload.
 */
export function resolveSessionCancelAction(
  meta: SessionMeta | undefined,
  lastSeenCancelTurn: string | undefined,
  machineId: MachineId,
  cancelRequest?: { id: string; turnId: string; pauseInbox?: boolean }
): CancelAction {
  if (!meta || meta.machineId !== machineId) {
    return { type: 'noop', reason: 'not-owned' };
  }
  if (meta.isArchived) {
    return { type: 'noop', reason: 'archived' };
  }

  const lastCanceledTurn = meta.lastCanceledTurn;
  if (typeof lastCanceledTurn !== 'string' || !lastCanceledTurn) {
    return { type: 'noop', reason: 'no-cancel-turn' };
  }
  if (
    lastCanceledTurn === lastSeenCancelTurn ||
    lastCanceledTurn === meta.lastAppliedCancelRequest
  ) {
    return { type: 'noop', reason: 'already-seen' };
  }

  if (isSessionCancelRequestMarker(lastCanceledTurn)) {
    if (
      typeof cancelRequest?.id !== 'string' ||
      !cancelRequest.id ||
      typeof cancelRequest.turnId !== 'string' ||
      !cancelRequest.turnId ||
      getSessionCancelRequestMarker(cancelRequest.id) !== lastCanceledTurn
    ) {
      return { type: 'noop', reason: 'awaiting-cancel-request' };
    }
    return {
      type: 'cancel',
      turnId: cancelRequest.turnId,
      cancelId: cancelRequest.id,
      policy: cancelRequest.pauseInbox === false ? 'interrupt' : 'stop',
    };
  }
  return { type: 'cancel', turnId: lastCanceledTurn, policy: 'stop' };
}

/**
 * Find the first user turn in history that needs to be dispatched.
 *
 * A user turn is considered "dispatchable" if any of these conditions is true:
 *
 * 1. **New status field** (`entry.status`): 'pending', 'seen', or 'processing'.
 *    Lifecycle: `pending` → `seen` → `processing` → `handled`.
 *    `pending_apply` is guide intent and is deliberately not dispatched here,
 *    unless an exact-id refused-steer activation (or legacy latest pointer)
 *    explicitly returns it to ordinary dispatch.
 *
 * 2. **Legacy read field** (`entry.read === false`): Older sessions without the
 *    `status` field.
 *
 * 3. **Meta pointer: processingUserMsgId**: Interrupted processing (crash recovery).
 *
 * 4. **Meta pointer: latestUserMsgId ≠ lastHandledUserMsgId**: Legacy dispatch
 *    mechanism.
 *
 * Every ID retained by `isMissingHistoryUserTurn` is excluded from every path:
 * recovery already surfaced its delivery failure, so a late payload must not be
 * resurrected by an unrelated activation. The exclusion is permanent for that
 * exact turn — the UI offers resending its content as a NEW message (new turn
 * id), never a revival of the old one.
 *
 * Returns the first matching entry (chronological scan), or null.
 */
export function findNextDispatchableUserTurn<T extends SessionDispatchEntry>(
  history: readonly T[],
  meta: SessionMeta,
  workspaceId?: string
): T | null {
  const fenced = getImportFence(meta, workspaceId).turnIds;
  // Concurrent queue promotion and steering can insert the same turn twice.
  // Match readTurn/updateEntry: only the last stored copy owns that identity.
  const lastPositions = new Map(history.map((entry, index) => [entry.id, index]));
  for (const [index, entry] of history.entries()) {
    if (lastPositions.get(entry.id) !== index) continue;
    if (entry.role !== 'user') {
      continue;
    }
    if (isImportedAcpReplayUserTurn(entry, meta)) {
      continue;
    }
    // Input carried by a workspace bundle into this workspace is history, not work.
    if (fenced.includes(entry.id)) continue;
    // Applied guidance is already consumed, including across a daemon restart.
    if (entry.inputConfig?._lodyDeliveryKind === 'steer') continue;
    // Recovery already surfaced a delivery failure for this exact activation.
    // A history payload that arrives after the bounded wait must not resurrect
    // the failed turn when an unrelated signal opens the room later.
    // `settledActivationUserMsgId` needs no twin exclusion here: a settled turn
    // is terminal in history by construction, so no path below can return it.
    if (isMissingHistoryUserTurn(meta, entry.id)) {
      continue;
    }

    // Path 1: New status field — explicit lifecycle state
    if (typeof entry.status === 'string') {
      // Prepared input is inert until the producer commits its dispatch
      // pointer. History sync or stale status repair is not authorization.
      if (entry.status === 'prepared') {
        if (entry.id === getPendingUserTurnActivationId(meta)) return entry;
        continue;
      }
      if (entry.status === 'pending' || entry.status === 'seen' || entry.status === 'processing') {
        return entry;
      }
      // The activation can arrive before the history status change. Only a
      // proven refusal (or a legacy producer promotion) authorizes that guide
      // to run as an ordinary turn.
      if (
        entry.status === 'pending_apply' &&
        (meta.steerTurnStatuses?.[entry.id] === 'pending' ||
          (entry.id === meta.latestUserMsgId && entry.id !== meta.lastHandledUserMsgId))
      ) {
        return entry;
      }
      continue; // 'handled', 'error', etc. — skip
    }

    // Path 2: Legacy read field
    if (entry.read === false) {
      return entry;
    }

    // Path 3: Interrupted processing (CRA crash recovery)
    if (entry.id === meta.processingUserMsgId) {
      return entry;
    }

    // Path 4: Legacy meta pointer dispatch
    if (entry.id === meta.latestUserMsgId && entry.id !== meta.lastHandledUserMsgId) {
      return entry;
    }
  }

  return null;
}

/**
 * The input a start runs. An encrypted row's signature covers its input config and
 * never its displayed items, so its input comes from that config alone, exactly as
 * the signer and verifier normalize it; another writer's items never become its body.
 */
export function resolveDispatchTurnInput(
  entry: SessionHistoryInput,
  options: { readonly signedInputOnly?: boolean } = {}
): DispatchTurnInput {
  const configuredBlocks = normalizeSessionInputBlocks(entry.inputConfig?.inputBlocks, '');
  const fallbackBlocks = normalizeSessionInputBlocks(undefined, entry.inputConfig?.prompt ?? '');
  if (options.signedInputOnly) {
    const inputBlocks = configuredBlocks.length > 0 ? configuredBlocks : fallbackBlocks;
    return {
      inputBlocks,
      prompt: entry.inputConfig?.prompt ?? extractPromptPreviewFromInputBlocks(inputBlocks),
    };
  }
  const historyBlocks = historyItemsToInputBlocks(entry.items);
  const inputBlocks =
    configuredBlocks.length > 0
      ? configuredBlocks
      : historyBlocks.length > 0
        ? historyBlocks
        : fallbackBlocks;
  const prompt =
    entry.inputConfig?.prompt ??
    extractPromptPreviewFromInputBlocks(inputBlocks.length > 0 ? inputBlocks : historyBlocks);

  return { inputBlocks, prompt };
}

export { resolvePendingAcpFork, resolveResumableAcpSessionId, resolveDispatchAcpSessionId };

/** A queued item (or its promotion) that a workspace import fenced off here. */
export function isImportFencedQueueItem(
  meta: Pick<SessionMeta, 'importFence'> | undefined,
  workspaceId: string | undefined,
  item: { $cid?: string; userTurnId?: string }
): boolean {
  const fence = getImportFence(meta, workspaceId);
  return (
    (item.$cid !== undefined && fence.queueItemIds.includes(item.$cid)) ||
    (item.userTurnId !== undefined && fence.turnIds.includes(item.userTurnId))
  );
}
