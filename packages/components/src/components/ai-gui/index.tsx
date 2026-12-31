import { forwardRef, memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import {
  isHumanOrLegacyMessageAuthor,
  isSessionHistoryStatusAwaitingStart,
  resolveSessionHistoryStatus,
  type SessionFilePayload,
  type SessionHistoryParsed,
  type SessionId,
  type SessionInputBlock,
  type WorkspaceId,
} from '@lody/shared';
import { conversationSearchJumpTargetAtom } from '@/atoms';
import { DEFAULT_CONVERSATION_FONT_SIZE, type ConversationFontSize } from '@/atoms/settings';
import { getSavedAnchorTurnId } from '@/lib/conversation-scroll/saved-state';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';
import type { AgentActivityTone } from './view';
import type { HistoryLiveWindow, LiveTurnActivity } from './assistant-turn-timing';
import {
  MessageRowView,
  SessionChatStreamView,
  type AssistantMessageAction,
  type CapacityRetryControl,
  type MessageFileDiffEntriesByTurn,
  type SessionChatStreamHandle,
  type SessionChatStreamViewProps,
  type UnreadEntryAnchor,
  type UserMessageEditMentionContext,
  type UserMessageEditSubmission,
} from './view';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { useConversationStreamItems } from '@/hooks/use-conversation-stream-items';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import { findLastIndex, loadedStart, type ConversationView } from '@/lib/conversation-view';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import type {
  SessionForkDestination,
  SessionForkWorktreeAvailability,
} from '@/components/sessions/session-fork-destination-menu';

export type {
  AssistantMessageAction,
  CapacityRetryControl,
  ChatStreamItem,
  EmptySessionItem,
  GoalCommand,
  MessageFileDiffEntriesByTurn,
  PlaceholderSessionItem,
  SessionChatStreamHandle,
  SessionChatStreamViewProps,
  SessionChatUser,
  SessionMessageItem,
  UnreadEntryAnchor,
  UserMessageEditMentionContext,
  UserMessageEditSubmission,
  VisibleTurnRange,
} from './view';

export { MessageRowView, SessionChatStreamView } from './view';
export { MarkdownRenderer, type MarkdownRendererSize } from './markdown-renderer';

export interface SessionChatStreamProps {
  sessionId: SessionId;
  workspaceId?: WorkspaceId | null;
  /** Shows sender names and desktop profile cards in multi-member workspaces. */
  showSenderIdentity?: boolean;
  view: ConversationView | null;
  /** The stream is on screen; false for a mounted surface under `display: none`. */
  isVisible?: boolean;
  unreadEntry?: UnreadEntryAnchor | null;
  sessionCreatedAt?: string;
  dividerLabel?: string;
  className?: string;
  /** Scrolls as the first conversation row (for example, Session provenance). */
  leadingContent?: ReactNode;
  /** Scrolls after history as a local, not-yet-committed user message. */
  trailingContent?: ReactNode;
  localUserMessages?: SessionChatStreamViewProps['localUserMessages'];
  emptyState?: ReactNode;
  onAtBottomChange?: (atBottom: boolean) => void;
  showScrollToLatest?: boolean;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  /** The status is live work (not waiting on the user): shimmer it. */
  agentActivityShimmer?: boolean;
  /** Presence-derived activity; gates the running turn's timing and liveness. */
  liveTurnActivity?: LiveTurnActivity | null;
  historyLive?: HistoryLiveWindow;
  presenceLastOutputAt?: number | null;
  onFileDiffClick?: (turnId: string, filePath: string) => void;
  onFilePathClick?: (filePath: string) => void;
  /** Routes HTML attachment clicks to a live file or Browser surface. */
  onOpenHtmlFile?: (file: SessionFilePayload) => boolean;
  /** Opens an attachment preview as a side-panel tab; false when there is no panel. */
  onOpenFileAttachment?: (file: SessionFilePayload, sessionId: SessionId) => boolean;
  onAnnotateImage?: SessionChatStreamViewProps['onAnnotateImage'];
  messageFileDiffEntriesByTurn?: MessageFileDiffEntriesByTurn;
  assistantActions?: AssistantMessageAction[];
  assistantActionsMessageId?: string | null;
  onCopyContext?: (messageId: string) => void;
  onForkAsText?: (messageId: string) => void;
  forkDraftUserId?: string;
  onForkLastAssistant?: (
    turnId: string,
    destination?: SessionForkDestination,
    draft?: string
  ) => void;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  forkNewSessionAvailable?: boolean;
  onForkWorktreeMenuOpen?: () => void;
  onEditLastUser?: (
    message: SessionHistoryParsed,
    edit: UserMessageEditSubmission
  ) => Promise<boolean>;
  /** Composer-equivalent mention wiring for the edit-and-resend editor; leave
   *  unset on surfaces without a mention source (the editor degrades to plain
   *  text, and mentions hydrate off the visible tokens only when it is set). */
  editMentionContext?: UserMessageEditMentionContext;
  /** Resends an undelivered (missing-history-acked) user turn's content as a
   * NEW message; the row's "Not delivered" label opens the confirmation dialog. */
  onResendUndelivered?: (userTurnId: string, inputBlocks: SessionInputBlock[]) => Promise<boolean>;
  /** Bounded continuation control for the latest provider-capacity failure. */
  capacityRetry?: CapacityRetryControl;
  forkingAssistantMessageId?: string | null;
  /** Opens another session from an in-conversation link (e.g. a fork's origin). */
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  conversationFontSize?: ConversationFontSize;
  /** Full-page overlay that keeps the conversation outline independent of composer height. */
  outlineOverlayRoot?: HTMLElement | null;
  suppressStickyAutoScrollRef?: React.RefObject<boolean>;
}

const MessageRowConnected = memo(function MessageRowConnected({
  message,
  sessionId,
  workspaceId,
  showSenderIdentity,
  onNavigateSession,
  onEditLastUser,
  onResendUndelivered,
  capacityRetry,
  conversationFontSize,
  editMentionContext,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  workspaceId?: WorkspaceId | null;
  showSenderIdentity: boolean;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onEditLastUser?: (
    message: SessionHistoryParsed,
    edit: UserMessageEditSubmission
  ) => Promise<boolean>;
  /** Resends an undelivered (missing-history-acked) user turn's content as a
   * NEW message; the row's "Not delivered" label opens the confirmation dialog. */
  onResendUndelivered?: (userTurnId: string, inputBlocks: SessionInputBlock[]) => Promise<boolean>;
  capacityRetry?: CapacityRetryControl;
  conversationFontSize: ConversationFontSize;
  editMentionContext?: UserMessageEditMentionContext;
}) {
  const userInfo = useWorkspaceSenderProfile({
    userId: message.userId,
    workspaceId,
    enabled: message.role === 'user' && isHumanOrLegacyMessageAuthor(message.author),
  });

  return (
    <MessageRowView
      message={message}
      sessionId={sessionId}
      user={userInfo}
      showSenderIdentity={showSenderIdentity}
      onNavigateSession={onNavigateSession}
      onEdit={onEditLastUser}
      onResendUndelivered={onResendUndelivered}
      capacityRetry={capacityRetry}
      conversationFontSize={conversationFontSize}
      editMentionContext={editMentionContext}
    />
  );
});

const SessionChatStreamImpl = forwardRef<SessionChatStreamHandle, SessionChatStreamProps>(
  (
    {
      sessionId,
      workspaceId,
      showSenderIdentity = false,
      view,
      sessionCreatedAt: _sessionCreatedAt,
      dividerLabel: _dividerLabel,
      className,
      leadingContent,
      trailingContent,
      localUserMessages,
      emptyState,
      onAtBottomChange,
      showScrollToLatest = true,
      agentActivityLabel = null,
      agentActivityTone = 'primary',
      agentActivityShimmer,
      liveTurnActivity = null,
      historyLive,
      presenceLastOutputAt = null,
      onFileDiffClick,
      onFilePathClick,
      onOpenHtmlFile,
      onOpenFileAttachment,
      onAnnotateImage,
      messageFileDiffEntriesByTurn,
      assistantActions,
      assistantActionsMessageId,
      onForkLastAssistant,
      forkDraftUserId,
      onCopyContext,
      onForkAsText,
      forkWorktreeAvailability,
      forkNewSessionAvailable,
      onForkWorktreeMenuOpen,
      forkingAssistantMessageId,
      onNavigateSession,
      onEditLastUser,
      onResendUndelivered,
      capacityRetry,
      conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
      suppressStickyAutoScrollRef,
      outlineOverlayRoot,
      editMentionContext,
      isVisible = true,
      unreadEntry = null,
    },
    ref
  ) => {
    const version = useConversationVersion(view);
    // Read once per mount: the scroll engine restores this session's reading
    // position into this turn, so load it before the first viewport report.
    const [savedFocusTurnId] = useState(() => getSavedAnchorTurnId(sessionId));
    const lastUnreadAnchorTurnId = useMemo(() => {
      if (!unreadEntry?.active || !view) return null;
      let hasUnfinishedAssistant = false;
      let candidate: string | null = null;
      const start = loadedStart(view);
      for (let i = start; i < view.turnCount; i += 1) {
        const row = view.index(i);
        if (!row) continue;
        if (row.role === 'assistant') {
          hasUnfinishedAssistant = row.finished !== true && typeof row.endedAt !== 'number';
          continue;
        }
        if (row.role !== 'user') continue;
        const isSteer = view.turn(i)?.inputConfig?._lodyDeliveryKind === 'steer';
        if (
          hasUnfinishedAssistant &&
          !isSteer &&
          isSessionHistoryStatusAwaitingStart(resolveSessionHistoryStatus(row))
        ) {
          continue;
        }
        candidate = row.id;
      }
      return candidate;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [unreadEntry?.active, view, version]);
    const searchJumpTarget = useAtomValue(conversationSearchJumpTargetAtom);
    const searchJumpTurnId =
      searchJumpTarget?.sessionId === sessionId ? searchJumpTarget.messageId : null;
    const preferFollowOnUnread =
      liveTurnActivity === 'working' ||
      (liveTurnActivity !== 'awaitingUser' && Boolean(agentActivityLabel && agentActivityShimmer));
    const initialFocusTurnId =
      searchJumpTurnId ??
      (unreadEntry?.active && !preferFollowOnUnread ? lastUnreadAnchorTurnId : savedFocusTurnId);
    const {
      initialWindowReady,
      items,
      lastAssistantMessageId,
      lastCompletedAssistantMessageId,
      onVisibleTurnRangeChange: handleVisibleTurnRangeChange,
      onOutlinePreviewRound: handleOutlinePreviewRound,
      onRetainedTurnIdsChange,
    } = useConversationStreamItems(view, sessionId, { initialFocusTurnId });

    const stableOnFileDiffClick = useStableCallback((turnId: string, filePath: string) => {
      onFileDiffClick?.(turnId, filePath);
    });
    const stableOnFilePathClick = useStableCallback((filePath: string) => {
      onFilePathClick?.(filePath);
    });
    const stableOnNavigateSession = useStableCallback((target: SessionNavigationTarget) => {
      onNavigateSession?.(target);
    });
    const stableOnCopyContext = useStableCallback((messageId: string) =>
      onCopyContext?.(messageId)
    );
    const stableOnForkAsText = useStableCallback((messageId: string) => onForkAsText?.(messageId));
    const stableOnForkLastAssistant = useStableCallback(
      (turnId: string, destination?: SessionForkDestination, draft?: string) => {
        onForkLastAssistant?.(turnId, destination, draft);
      }
    );
    const hasFileDiffClick = onFileDiffClick !== undefined;
    const hasFilePathClick = onFilePathClick !== undefined;
    const hasNavigateSession = onNavigateSession !== undefined;
    const hasForkLastAssistant = onForkLastAssistant !== undefined;
    const lastUserMessageId = useMemo(() => {
      if (!view) return null;
      const index = findLastIndex(view, (row) => row.role === 'user');
      return index >= 0 ? (view.index(index)?.id ?? null) : null;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view, version]);

    const renderMessageRow = useCallback(
      ({
        message,
        sessionId: messageSessionId,
      }: {
        message: SessionHistoryParsed;
        sessionId: SessionId;
      }) => {
        return (
          <MessageRowConnected
            message={message}
            sessionId={messageSessionId}
            workspaceId={workspaceId}
            showSenderIdentity={showSenderIdentity}
            onNavigateSession={hasNavigateSession ? stableOnNavigateSession : undefined}
            onEditLastUser={
              onEditLastUser && message.id === lastUserMessageId ? onEditLastUser : undefined
            }
            editMentionContext={editMentionContext}
            onResendUndelivered={onResendUndelivered}
            capacityRetry={message.id === capacityRetry?.noticeId ? capacityRetry : undefined}
            conversationFontSize={conversationFontSize}
          />
        );
      },
      [
        conversationFontSize,
        editMentionContext,
        hasNavigateSession,
        lastUserMessageId,
        onEditLastUser,
        onResendUndelivered,
        capacityRetry,
        stableOnNavigateSession,
        showSenderIdentity,
        workspaceId,
      ]
    );

    return (
      <SessionChatStreamView
        initialWindowReady={initialWindowReady}
        isVisible={isVisible}
        unreadEntry={unreadEntry}
        ref={ref}
        items={items}
        sessionId={sessionId}
        className={className}
        leadingContent={leadingContent}
        trailingContent={trailingContent}
        localUserMessages={localUserMessages}
        emptyState={emptyState}
        onAtBottomChange={onAtBottomChange}
        showScrollToLatest={showScrollToLatest}
        renderMessageRow={renderMessageRow}
        onFileDiffClick={hasFileDiffClick ? stableOnFileDiffClick : undefined}
        onFilePathClick={hasFilePathClick ? stableOnFilePathClick : undefined}
        onOpenHtmlFile={onOpenHtmlFile}
        onOpenFileAttachment={onOpenFileAttachment}
        onAnnotateImage={onAnnotateImage}
        lastAssistantMessageId={lastAssistantMessageId}
        lastCompletedAssistantMessageId={lastCompletedAssistantMessageId}
        messageFileDiffEntriesByTurn={messageFileDiffEntriesByTurn}
        assistantActions={assistantActions}
        assistantActionsMessageId={assistantActionsMessageId}
        onCopyContext={onCopyContext ? stableOnCopyContext : undefined}
        onForkAsText={onForkAsText ? stableOnForkAsText : undefined}
        onForkLastAssistant={hasForkLastAssistant ? stableOnForkLastAssistant : undefined}
        forkDraftUserId={forkDraftUserId}
        forkWorktreeAvailability={forkWorktreeAvailability}
        forkNewSessionAvailable={forkNewSessionAvailable}
        onForkWorktreeMenuOpen={onForkWorktreeMenuOpen}
        forkingAssistantMessageId={forkingAssistantMessageId}
        agentActivityLabel={agentActivityLabel}
        agentActivityTone={agentActivityTone}
        agentActivityShimmer={agentActivityShimmer}
        liveTurnActivity={liveTurnActivity}
        {...(historyLive ? { historyLive } : {})}
        presenceLastOutputAt={presenceLastOutputAt}
        conversationFontSize={conversationFontSize}
        suppressStickyAutoScrollRef={suppressStickyAutoScrollRef}
        outlineOverlayRoot={outlineOverlayRoot}
        conversationView={view}
        onRetainedTurnIdsChange={onRetainedTurnIdsChange}
        onVisibleTurnRangeChange={handleVisibleTurnRangeChange}
        onOutlinePreviewRound={handleOutlinePreviewRound}
      />
    );
  }
);

export const SessionChatStream = memo(SessionChatStreamImpl);
SessionChatStream.displayName = 'SessionChatStream';

export default SessionChatStream;
