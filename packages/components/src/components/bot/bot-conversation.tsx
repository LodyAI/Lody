import {
  DEFAULT_BOT_NAME,
  getSessionRoomId,
  readSessionBotId,
  type BotId,
  type BotReplyRef,
  type GitHubMergeMethod,
  type SessionId,
  type SessionPullRequestView,
} from '@lody/shared';
import { useBotProfileForSession, useWorkspaceBotById } from '@/hooks/use-workspace-bots-catalog';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { useAtomValue, useSetAtom } from 'jotai';
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import {
  BotInboxLinkProvider,
  ExternalLinkHandlerProvider,
  type BotInboxLinkBridge,
} from '@/components/ai-gui/session-link-context';
import { botNeedsYouDeckSelectionAtom, resolveBotInboxCardBucket } from './bot-needs-you-deck';
import { useAcceptBotTasks, useBotTasksData } from './bot-task-board';
import type { BotTaskBoardRow } from './bot-task-board-model';
import {
  useBotActionExecutor,
  type BotBubbleActionExecutionRequest,
  type BotCardDismissRequest,
  type BotCardFeedbackRequest,
} from './use-bot-action-executor';
import type { BotPreviewChildAttentionItem } from './bot-child-attention-cards';

/**
 * Project mode: the coordinator's conversation shows people what changed, not
 * the machinery. Receipts and creation cards collapse into one "changes" line
 * whose task states come from the tasks themselves (including accepted/archived
 * tasks, so their titles and Accepted state stay intact).
 *
 * Presentation only: history, model input and receipts are untouched, so the
 * full rows are one click away and copy/export still see everything.
 */
type BotConversationValue = {
  tasks: ReadonlyMap<string, BotTaskBoardRow>;
  botId?: BotId | null;
  botName?: string;
  botAvatarUrl?: string | null;
  openTask: (sessionId: string) => void;
  openPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  openInboxCard?: (cardId: string) => void;
  acceptTasks?: (sessionIds: readonly string[]) => void;
  openExternalLink?: (href: string, label?: string) => boolean;
  replyCountByRootId?: ReadonlyMap<string, number>;
  activeThreadRootId?: string | null;
  onReplyToBubble?: (reply: BotReplyRef) => void;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
  preferredMergeMethod?: GitHubMergeMethod;
  supportedActionCommands?: ReadonlySet<string>;
  onExecuteBubbleAction?: (req: BotBubbleActionExecutionRequest) => Promise<void> | void;
  onSubmitCardFeedback?: (req: BotCardFeedbackRequest) => Promise<boolean> | boolean;
  onDismissBubbleCard?: (req: BotCardDismissRequest) => Promise<void> | void;
  previewChildAttention?: readonly BotPreviewChildAttentionItem[];
};

const CoordinatorConversationContext = createContext<BotConversationValue | null>(null);

/** `null` outside a project coordinator's own conversation. */
export const useBotConversation = (): BotConversationValue | null =>
  useContext(CoordinatorConversationContext);

const noopAsyncFalse = async () => false;
const noopVoid = () => {};

export function BotConversationProvider({
  coordinatorSessionId,
  onOpenTask,
  onOpenPr,
  onOpenExternalLink,
  replyCountByRootId,
  activeThreadRootId = null,
  onReplyToBubble,
  onOpenThread,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  onPrefillChildSession,
  children,
}: {
  coordinatorSessionId: string;
  onOpenTask: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onOpenExternalLink?: (href: string, label?: string) => boolean;
  replyCountByRootId?: ReadonlyMap<string, number>;
  activeThreadRootId?: string | null;
  onReplyToBubble?: (reply: BotReplyRef) => void;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
  onSendCoordinatorPrompt?: (prompt: string, replyTo: BotReplyRef) => Promise<boolean>;
  onPrefillCoordinatorPrompt?: (
    prompt: string,
    replyTo: BotReplyRef,
    activeThreadRootId?: string | null
  ) => void;
  onPrefillChildSession?: (sessionId: SessionId, prompt: string) => void;
  children: ReactNode;
}) {
  const sessionMeta = useAtomValue(
    sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId as SessionId))
  );
  const botProfile = useBotProfileForSession(sessionMeta, coordinatorSessionId);
  const workspaceBot = useWorkspaceBotById(readSessionBotId(sessionMeta) ?? coordinatorSessionId);
  const resolvedBotId = (workspaceBot?.id ?? readSessionBotId(sessionMeta) ?? null) as BotId | null;
  const botName = botProfile?.name ?? DEFAULT_BOT_NAME;
  const botAvatarUrl = botProfile?.avatarUrl ?? null;
  const tasks = useBotTasksData(coordinatorSessionId);
  const { cards: inboxCards } = useBotInboxCards({ enabled: true });
  const setDeckSelection = useSetAtom(botNeedsYouDeckSelectionAtom);
  const openInboxCard = useCallback(
    (cardId: string) => {
      const card = inboxCards[cardId];
      if (!card) return;
      setDeckSelection({
        botId: card.botId as BotId,
        bucket: resolveBotInboxCardBucket(card),
        cardId: card.id,
      });
    },
    [inboxCards, setDeckSelection]
  );
  const acceptTasks = useAcceptBotTasks();
  const inboxLinkBridge = useMemo<BotInboxLinkBridge>(
    () => ({
      openInboxCard,
      isHandled: (cardId) => Boolean(inboxCards[cardId] && inboxCards[cardId]!.status !== 'active'),
    }),
    [inboxCards, openInboxCard]
  );
  const {
    executeBubbleAction,
    submitCardFeedback,
    dismissCard,
    supportedCommands,
    preferredMergeMethod,
  } = useBotActionExecutor({
    coordinatorSessionId: coordinatorSessionId as SessionId,
    tasks,
    onOpenTask,
    onOpenPr: onOpenPr ?? noopVoid,
    onOpenExternalLink,
    onSendCoordinatorPrompt: onSendCoordinatorPrompt ?? noopAsyncFalse,
    onPrefillCoordinatorPrompt: onPrefillCoordinatorPrompt ?? noopVoid,
    onPrefillChildSession: onPrefillChildSession ?? noopVoid,
  });
  const value = useMemo<BotConversationValue>(
    () => ({
      tasks,
      botId: resolvedBotId,
      botName,
      botAvatarUrl,
      openTask: onOpenTask,
      openPr: onOpenPr,
      openInboxCard,
      acceptTasks,
      openExternalLink: onOpenExternalLink,
      replyCountByRootId,
      activeThreadRootId,
      onReplyToBubble,
      onOpenThread,
      preferredMergeMethod,
      supportedActionCommands: supportedCommands,
      onExecuteBubbleAction: executeBubbleAction,
      onSubmitCardFeedback: submitCardFeedback,
      onDismissBubbleCard: dismissCard,
    }),
    [
      acceptTasks,
      activeThreadRootId,
      botAvatarUrl,
      resolvedBotId,
      botName,
      dismissCard,
      executeBubbleAction,
      onOpenExternalLink,
      openInboxCard,
      onOpenPr,
      onOpenTask,
      onOpenThread,
      onReplyToBubble,
      preferredMergeMethod,
      replyCountByRootId,
      submitCardFeedback,
      supportedCommands,
      tasks,
    ]
  );
  return (
    <CoordinatorConversationContext.Provider value={value}>
      <BotInboxLinkProvider bridge={inboxLinkBridge}>
        <ExternalLinkHandlerProvider handler={onOpenExternalLink}>
          {children}
        </ExternalLinkHandlerProvider>
      </BotInboxLinkProvider>
    </CoordinatorConversationContext.Provider>
  );
}

export type { BotConversationValue };

/** Supplies the value directly, for stories that render without a workspace. */
export function BotConversationPreviewProvider({
  value,
  children,
}: {
  value: BotConversationValue;
  children: ReactNode;
}) {
  return (
    <CoordinatorConversationContext.Provider value={value}>
      <ExternalLinkHandlerProvider handler={value.openExternalLink}>
        {children}
      </ExternalLinkHandlerProvider>
    </CoordinatorConversationContext.Provider>
  );
}
