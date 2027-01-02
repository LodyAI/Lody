import { historyValuesEqual } from '@lody/shared/history-writer';
import { queuedInputEvidence, sessionQueueFingerprint, type MessageQueueItem } from '@lody/shared';
import type { PendingSessionSend } from './session-pending-sends';

/** The legacy queue has no host receipt. A persisted edit is for recovery only. */
export const isSavedQueueEdit = (send: PendingSessionSend) =>
  !!send.persisted && !!send.queueReplace && !send.owner;

export function localInputRevision(send: PendingSessionSend) {
  return send.operation && send.historyBackend
    ? 'qr1:' + sessionQueueFingerprint(send.workspaceId, send.historyBackend, send.operation)
    : undefined;
}

export type SessionSendState = 'sending' | 'failed';

/** Renderer-local projection of the in-memory pending sends of one session; never synced. */
export type SessionSendStatus = {
  state: SessionSendState;
  /** 0–100 across every held message of the session. */
  progress: number;
  sentBytes: number;
  totalBytes: number;
  /** A new conversation whose first message has not been written yet. */
  unsentNewConversation: boolean;
};

type Attachment = PendingSessionSend['attachments'][number];

function attachmentBytes(attachment: Attachment): number {
  if (attachment.source) return attachment.source.size;
  const ready = attachment.ready as { sizeBytes?: unknown } | undefined;
  return typeof ready?.sizeBytes === 'number' ? ready.sizeBytes : 0;
}

function attachmentSentBytes(attachment: Attachment): number {
  const total = attachmentBytes(attachment);
  if (attachment.ready) return total;
  const progress = Math.min(100, Math.max(0, attachment.progress ?? 0));
  return (total * progress) / 100;
}

function sendBytes(send: PendingSessionSend) {
  let totalBytes = 0;
  let sentBytes = 0;
  for (const attachment of send.attachments) {
    totalBytes += attachmentBytes(attachment);
    sentBytes += attachmentSentBytes(attachment);
  }
  return { totalBytes, sentBytes };
}

/** Without measurable bytes, a held message sits at the start of its ring. */
const WAITING_PROGRESS = 5;

function progressOf(sentBytes: number, totalBytes: number) {
  return totalBytes > 0
    ? Math.min(99, Math.round((sentBytes / totalBytes) * 100))
    : WAITING_PROGRESS;
}

export type SessionSendProgress = {
  state: SessionSendState;
  /** 0–100 from attachment bytes when measurable. */
  progress: number;
  sentBytes: number;
  totalBytes: number;
};

/** One held message's own status, for surfaces that list messages separately. */
export function deriveSessionSendProgress(send: PendingSessionSend): SessionSendProgress {
  const { totalBytes, sentBytes } = sendBytes(send);
  return {
    state: send.error ? 'failed' : 'sending',
    progress: progressOf(sentBytes, totalBytes),
    sentBytes: Math.round(sentBytes),
    totalBytes,
  };
}

/**
 * A queue-bound message was routed to the queue because the Agent was busy. Until
 * it is written it must not exist as an executable queue row, so it is SHOWN in
 * the queue sheet rather than the conversation stream, where it would otherwise
 * jump into the queue once its upload finished.
 */
export function isQueueBoundSend(send: PendingSessionSend): boolean {
  return Boolean(send.queue);
}

/** Compare the whole selected input. Lock renewal changes no authored fields. */
export function sameQueueInput(current: MessageQueueItem, selected: MessageQueueItem) {
  return historyValuesEqual(current, {
    ...selected,
    isEditing: current.isEditing,
    editingStartedAt: current.editingStartedAt,
  });
}

/** A CID survives an in-place edit. Only the copy of this particular input
 * can be hidden or explicitly superseded with its row. */
export function matchesSavedEdit(send: PendingSessionSend, item: MessageQueueItem): boolean {
  if (
    !isSavedQueueEdit(send) ||
    send.queueReplace?.cid !== item.$cid ||
    send.entry.id !== item.userTurnId ||
    send.entry.userId !== item.userId
  )
    return false;
  const evidence = queuedInputEvidence(send.entry.inputConfig);
  return !!evidence && evidence === queuedInputEvidence(item.acpSessionConfig);
}

/**
 * The local rows the queue sheet draws below the real queue, in send order. A
 * send whose queue item is already in the synced queue is hidden, so the two
 * never render together.
 */
export function selectPendingQueueSends(
  sends: readonly PendingSessionSend[],
  sessionId: string,
  queuedTurnIds: ReadonlyMap<string, MessageQueueItem>
): PendingSessionSend[] {
  return sends.filter((send) => {
    if (send.sessionId !== sessionId || !isQueueBoundSend(send)) return false;
    // Held edits use their original row while it exists. If another
    // consumer wins, keep the unsaved replacement as a separate draft.
    if (send.queueReplace) {
      const item = queuedTurnIds.get(send.queueReplace.cid);
      if (item) return isSavedQueueEdit(send) && !matchesSavedEdit(send, item);
    }
    if (send.owner && !send.operation) return true;
    return !queuedTurnIds.has(localInputRevision(send) ?? send.id);
  });
}

/** Held composer edits of existing rows in this conversation, by row `cid`. */
export function selectPendingQueueEdits(
  sends: readonly PendingSessionSend[],
  sessionId: string
): ReadonlyMap<string, PendingSessionSend> {
  const edits = new Map<string, PendingSessionSend>();
  for (const send of sends)
    if (send.sessionId === sessionId && send.queueReplace && !isSavedQueueEdit(send))
      edits.set(send.queueReplace.cid, send);
  return edits;
}

export function deriveSessionSendStatuses(
  sends: readonly PendingSessionSend[]
): Record<string, SessionSendStatus> {
  const bySession = new Map<string, PendingSessionSend[]>();
  for (const send of sends) {
    if (send.inputState) continue;
    const list = bySession.get(send.sessionId);
    if (list) list.push(send);
    else bySession.set(send.sessionId, [send]);
  }
  const statuses: Record<string, SessionSendStatus> = {};
  for (const [sessionId, list] of bySession) {
    let totalBytes = 0;
    let sentBytes = 0;
    let failed = false;
    let unsentNewConversation = false;
    for (const send of list) {
      if (send.error) failed = true;
      if (send.creation) unsentNewConversation = true;
      const bytes = sendBytes(send);
      totalBytes += bytes.totalBytes;
      sentBytes += bytes.sentBytes;
    }
    statuses[sessionId] = {
      state: failed ? 'failed' : 'sending',
      progress: progressOf(sentBytes, totalBytes),
      sentBytes: Math.round(sentBytes),
      totalBytes,
      unsentNewConversation,
    };
  }
  return statuses;
}
