import {
  expiredSnoozeTimestamp,
  getServerNow,
  getSessionRoomId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useEffect, useMemo, useRef, useState } from 'react';
import { pendingSendSessionMetasAtom } from '@/atoms/doc-meta';
import type { UnreadEntryAnchor } from '@/components/ai-gui/view';
import type { SessionActions } from '@/hooks/use-session-actions';
import {
  getEffectiveSessionLastMessageAt,
  resolveManualUnreadLatch,
  sessionHasUnreadMessages,
  shouldAcknowledgeSessionFailure,
  shouldMarkSessionRead,
  type ReadReceiptSnapshot,
} from '@/lib/session-read-receipt';
import { useWindowReadEngagement } from '@/lib/window-read-engagement';

const parseTimestamp = (value?: number | string | null): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const asNumber = Number(trimmed);
  if (Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
};

/** Inputs for tracking unread-entry anchors and engagement-gated read/failure receipts. */
export interface UseSessionReadReceiptsOptions {
  session: SessionMeta;
  /** Optional parent workspace session whose expired snooze also requires acknowledgement. */
  workspaceSession?: Pick<SessionMeta, 'snoozedUntil' | 'lastReadAt'> | null;
  /** Whether this conversation surface is currently on screen. */
  isVisible: boolean;
  /** False for split header/toolbar instances that do not render the transcript. */
  rendersConversation?: boolean;
  /** Whether the transcript sync window is currently live. */
  isHistoryLive: boolean;
  markSessionRead: SessionActions['markSessionRead'];
  acknowledgeSessionFailure: SessionActions['acknowledgeSessionFailure'];
}

/**
 * Tracks the unread-entry anchor across visibility transitions and clears read
 * receipts or latest-turn failures only while the conversation is visible in an
 * active, interacted foreground window (respecting manual "mark as unread").
 */
export function useSessionReadReceipts({
  session,
  workspaceSession,
  isVisible,
  rendersConversation = true,
  isHistoryLive,
  markSessionRead,
  acknowledgeSessionFailure,
}: UseSessionReadReceiptsOptions): UnreadEntryAnchor | null {
  const {
    isWindowActive: isWindowReadActive,
    hasPageInteraction: hasWindowReadInteraction,
    engagementRevision: windowReadEngagementRevision,
    getLatestState: getLatestWindowReadEngagement,
  } = useWindowReadEngagement();
  const pendingSendMetas = useAtomValue(pendingSendSessionMetasAtom);
  const isPendingCreation = getSessionRoomId(session.id) in pendingSendMetas;
  const prevReadSnapshotRef = useRef<ReadReceiptSnapshot | null>(null);
  const manualUnreadAtMessageRef = useRef<number | null>(null);

  useEffect(() => {
    if (isPendingCreation) return;
    const lastMessageAt = getEffectiveSessionLastMessageAt({
      lastMessageAt: parseTimestamp(session.lastMessageAt),
      unreadMessageAt: parseTimestamp(session.unreadMessageAt),
      snoozedUntil: parseTimestamp(session.snoozedUntil),
    });
    const lastReadAt = parseTimestamp(session.lastReadAt);
    const snapshot: ReadReceiptSnapshot = {
      sessionId: session.id,
      isVisible,
      lastMessageAt,
      lastReadAt,
    };
    const manualUnreadAt = resolveManualUnreadLatch(
      prevReadSnapshotRef.current,
      snapshot,
      manualUnreadAtMessageRef.current
    );
    prevReadSnapshotRef.current = snapshot;
    manualUnreadAtMessageRef.current = manualUnreadAt;

    const manualUnreadLatched =
      manualUnreadAt !== null && lastMessageAt !== null && lastMessageAt <= manualUnreadAt;
    const liveEngagement = getLatestWindowReadEngagement();
    const readGate = {
      rendersConversation,
      isVisible,
      isWindowActive: isWindowReadActive && liveEngagement.isWindowActive,
      hasPageInteraction: hasWindowReadInteraction && liveEngagement.hasPageInteraction,
    };
    const rootWokeAt =
      session.parentSessionId && workspaceSession
        ? expiredSnoozeTimestamp(parseTimestamp(workspaceSession.snoozedUntil), getServerNow())
        : null;
    const needsRead =
      !manualUnreadLatched &&
      (shouldMarkSessionRead({ ...readGate, lastMessageAt, lastReadAt }) ||
        (rootWokeAt !== null &&
          shouldMarkSessionRead({
            ...readGate,
            lastMessageAt: rootWokeAt,
            lastReadAt: parseTimestamp(workspaceSession?.lastReadAt),
          })));
    const needsFailureAck = shouldAcknowledgeSessionFailure({
      ...readGate,
      isTabClosed: session.isTabClosed,
      isArchived: session.isArchived,
      lastFailedUserMsgId: session.lastFailedUserMsgId,
      lastHandledUserMsgId: session.lastHandledUserMsgId,
      lastSeenFailedUserMsgId: session.lastSeenFailedUserMsgId,
    });
    if (needsRead) {
      void markSessionRead(session.id, lastMessageAt).catch((error: unknown) => {
        console.warn('Failed to mark session as read', error);
      });
    } else if (needsFailureAck && session.lastFailedUserMsgId) {
      void acknowledgeSessionFailure(session.id, session.lastFailedUserMsgId).catch(
        (error: unknown) => {
          console.warn('Failed to acknowledge session failure', error);
        }
      );
    }
  }, [
    acknowledgeSessionFailure,
    getLatestWindowReadEngagement,
    hasWindowReadInteraction,
    isPendingCreation,
    isVisible,
    isWindowReadActive,
    markSessionRead,
    rendersConversation,
    session.id,
    session.isArchived,
    session.isTabClosed,
    session.lastFailedUserMsgId,
    session.lastHandledUserMsgId,
    session.lastMessageAt,
    session.lastReadAt,
    session.lastSeenFailedUserMsgId,
    session.parentSessionId,
    session.snoozedUntil,
    session.unreadMessageAt,
    windowReadEngagementRevision,
    workspaceSession,
  ]);

  const streamSurfaceVisible = isVisible && rendersConversation;
  const [unreadEntryState, setUnreadEntryState] = useState<{
    sessionId: SessionId;
    wasVisible: boolean;
    token: number;
    active: boolean;
  }>(() => ({
    sessionId: session.id,
    wasVisible: streamSurfaceVisible,
    token: streamSurfaceVisible ? 1 : 0,
    active: streamSurfaceVisible && sessionHasUnreadMessages(session),
  }));
  if (
    unreadEntryState.sessionId !== session.id ||
    unreadEntryState.wasVisible !== streamSurfaceVisible
  ) {
    const becameVisible =
      streamSurfaceVisible &&
      (unreadEntryState.sessionId !== session.id || !unreadEntryState.wasVisible);
    setUnreadEntryState({
      sessionId: session.id,
      wasVisible: streamSurfaceVisible,
      token: becameVisible ? unreadEntryState.token + 1 : unreadEntryState.token,
      active: becameVisible
        ? sessionHasUnreadMessages(session)
        : unreadEntryState.sessionId === session.id
          ? unreadEntryState.active
          : false,
    });
  }

  return useMemo<UnreadEntryAnchor | null>(
    () =>
      unreadEntryState.active && unreadEntryState.token > 0
        ? {
            token: unreadEntryState.token,
            active: true,
            synced: isHistoryLive,
          }
        : null,
    [isHistoryLive, unreadEntryState.active, unreadEntryState.token]
  );
}
