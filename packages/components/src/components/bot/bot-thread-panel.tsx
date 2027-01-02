import * as stylex from '@stylexjs/stylex';
import {
  createBotReplyRef,
  DEFAULT_BOT_NAME,
  formatBotAnchorId,
  getSessionRoomId,
  parseBotAnchorId,
  parseThreadRootsScalar,
  type BotReplyRef,
  type GitHubMergeMethod,
  type SessionHistoryParsed,
  type SessionId,
  type SessionPullRequestView,
} from '@lody/shared';
import { useBotProfileForSession } from '@/hooks/use-workspace-bots-catalog';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { composerActionButtonTheme } from '@/components/chat/composer-action-button.stylex';
import { useAtomValue } from 'jotai';
import { ArrowUp } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { readBotThreadDraft, writeBotThreadDraft } from './bot-composer-draft';
import {
  conversationFontSizeAtom,
  DEFAULT_CONVERSATION_FONT_SIZE,
  type ConversationFontSize,
} from '@/atoms/settings';
import type { AgentActivityTone, ChatStreamItem } from '@/components/ai-gui/view';
import { streamItemsFromBotHistory } from './bot-action-engine';
import { BotMessageStream } from './bot-message-stream';
import { ChatComposer } from '@/components/chat/chat-composer';
import {
  SessionConversationPage,
  SessionConversationPageBody,
} from '@/components/sessions/session-conversation-page';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import { loadedStart, type ConversationView, type TurnIndexRow } from '@/lib/conversation-view';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { useResolvedTheme } from '@/theme-provider';
import type { ComposerInputElement } from '@/ui/mention/composer-input';
import { BotConversationPreviewProvider, type BotConversationValue } from './bot-conversation';
import { useBotReadBubbles } from './bot-read-bubbles';
import { BotComposerReplyBanner } from './bot-reply-ui';
import {
  collectThreadLinkedSessionIds,
  dedupeThreadLinkedTasks,
  filterThreadStreamItems,
  resolveAssistantCausalTurnId,
  type BotThreadDirectoryIndex,
} from './bot-thread-model';
import { useBotTasksData } from './bot-task-board';
import {
  resolveOrderedSessionPullRequests,
  type BotTaskBoardBucket,
  type BotTaskBoardRow,
} from './bot-task-board-model';
import { BotTaskBoardPrStack } from './bot-task-board-pr-stack';
import {
  useBotActionExecutor,
  type BotBubbleActionExecutionRequest,
  type BotCardDismissRequest,
} from './use-bot-action-executor';

const STATE_LABELS: Record<BotTaskBoardBucket, [key: string, fallback: string]> = {
  needsYou: ['bot.board.needsYou', 'Needs you'],
  working: ['bot.board.working', 'In progress'],
  review: ['bot.board.done', 'Done'],
  accepted: ['bot.board.done', 'Done'],
};

const styles = stylex.create({
  fullHeight: {
    height: '100%',
  },
  primaryAction: {
    boxShadow: {
      default: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':focus-visible': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':active': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    },
    transitionProperty: 'all',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
    translate: { default: null, ':active': '0 1px' },
  },
  linkedHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '0.5px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.background,
    flexShrink: 0,
  },
  linkedLabel: {
    flexShrink: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    marginInlineEnd: space[1],
  },
  linkedItemGroup: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    maxWidth: '100%',
  },
  taskChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    maxWidth: 'min(260px, 100%)',
    minWidth: 0,
    overflow: 'hidden',
    paddingBlock: 2,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    cursor: 'pointer',
  },
  taskTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  state: {
    flexShrink: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  stateneedsYou: { color: colors.warning },
  stateworking: { color: colors.accent },
  statereview: { color: colors.label },
  stateaccepted: { color: colors.success },
  composerContainer: {
    paddingBlockEnd: space[3],
    paddingBlockStart: space[1],
    backgroundColor: colors.background,
    flexShrink: 0,
  },
  sendIcon: {
    width: 14,
    height: 14,
  },
  emptyState: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    paddingBlock: space[6],
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
});

function ThreadLinkedTaskItem({
  sessionId,
  task,
  onOpenTask,
  onOpenPr,
}: {
  sessionId: SessionId;
  task: BotTaskBoardRow | undefined;
  onOpenTask: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
}) {
  const { t } = useTranslation();
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const title =
    task?.workItemTitle?.trim() ||
    task?.session?.title?.trim() ||
    meta?.title?.trim() ||
    t('sessions.untitled', 'Untitled session');
  const bucket = task?.bucket ?? (meta?.isArchived ? 'accepted' : undefined);
  const prs = useMemo(
    () =>
      task?.pullRequests && task.pullRequests.length > 0
        ? task.pullRequests
        : meta
          ? resolveOrderedSessionPullRequests(meta)
          : [],
    [meta, task?.pullRequests]
  );
  const prStackRow = useMemo(
    () => ({
      session: task?.session ?? meta ?? null,
      members: task?.members ?? [],
      pullRequests: prs,
    }),
    [meta, prs, task?.members, task?.session]
  );

  return (
    <div {...stylex.props(styles.linkedItemGroup)} data-coordinator-thread-linked-task="">
      <button
        type="button"
        title={title}
        onClick={() => onOpenTask(sessionId)}
        {...stylex.props(styles.taskChip)}
      >
        <span {...stylex.props(styles.taskTitle)}>{title}</span>
        {bucket ? (
          <span {...stylex.props(styles.state, styles[`state${bucket}`])}>
            {t(STATE_LABELS[bucket][0], STATE_LABELS[bucket][1])}
          </span>
        ) : null}
      </button>
      {prs.length > 0 ? (
        <BotTaskBoardPrStack
          row={prStackRow}
          fallbackSessionId={sessionId}
          popoverAlign="start"
          onOpenPr={onOpenPr}
        />
      ) : null}
    </div>
  );
}

function readMessagePlainText(message: SessionHistoryParsed): string {
  const parts: string[] = [];
  for (const item of message.items) {
    if (item.type === 'text' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  if (parts.length > 0) return parts.join('\n');
  const prompt = message.inputConfig?.prompt?.trim();
  return prompt ?? '';
}

function matchesThreadDirectoryRow(
  row: TurnIndexRow | undefined,
  canonicalRootId: string,
  rootAnchor: ReturnType<typeof parseBotAnchorId>
): boolean {
  if (!row?.id) return false;
  if (
    rootAnchor?.kind === 'user_turn' &&
    row.role === 'assistant' &&
    resolveAssistantCausalTurnId(row.id, row.userTurnId) === rootAnchor.turnId
  ) {
    return true;
  }
  return parseThreadRootsScalar(row.threadRoots).includes(canonicalRootId);
}

export interface BotThreadPanelProps {
  coordinatorSessionId: SessionId;
  threadRootId: string;
  previewHint?: string;
  conversationView?: ConversationView | null;
  threadIndex?: BotThreadDirectoryIndex;
  /** Used in Storybook or static previews without a backing `ConversationView`. */
  fallbackItems?: readonly ChatStreamItem[];
  tasks: ReadonlyMap<string, BotTaskBoardRow>;
  onOpenTask: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onOpenExternalLink?: (href: string, label?: string) => boolean;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onSendReply?: (prompt: string, replyTo: BotReplyRef) => Promise<boolean> | boolean;
  preferredMergeMethod?: GitHubMergeMethod;
  supportedActionCommands?: ReadonlySet<string>;
  onExecuteBubbleAction?: (req: BotBubbleActionExecutionRequest) => Promise<void> | void;
  onDismissBubbleCard?: (req: BotCardDismissRequest) => Promise<void> | void;
  prefillBridgeRef?: React.MutableRefObject<
    ((prompt: string, replyTo: BotReplyRef) => void) | null
  >;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
  showSenderIdentity?: boolean;
  botMentionScope?: 'none' | 'direct' | 'all';
  isVisible?: boolean;
}

export function BotThreadPanel({
  coordinatorSessionId,
  threadRootId,
  previewHint,
  conversationView = null,
  threadIndex,
  fallbackItems,
  tasks,
  onOpenTask,
  onOpenPr,
  onOpenExternalLink,
  onNavigateSession,
  onSendReply,
  preferredMergeMethod,
  supportedActionCommands,
  onExecuteBubbleAction,
  onDismissBubbleCard,
  prefillBridgeRef,
  agentActivityLabel = null,
  agentActivityTone = 'primary',
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  showSenderIdentity = false,
  botMentionScope = 'none',
  isVisible = true,
}: BotThreadPanelProps) {
  const { t } = useTranslation();
  const resolvedTheme = useResolvedTheme();
  const composerTone = resolvedTheme === 'dark' ? 'dark' : 'light';
  const rootAnchor = useMemo(() => parseBotAnchorId(threadRootId), [threadRootId]);
  const canonicalRootId = useMemo(
    () => (rootAnchor ? formatBotAnchorId(rootAnchor) : threadRootId),
    [rootAnchor, threadRootId]
  );

  const viewVersion = useConversationVersion(conversationView);
  const structureVersion = conversationView?.structureVersion ?? 0;
  const turnCount = conversationView?.turnCount ?? 0;
  const [directoryMatchVersion, setDirectoryMatchVersion] = useState(0);

  const { scannedTurnIds, scannedTurnIdSet, scannedRootCausalId } = useMemo(() => {
    const ids: string[] = [];
    const idSet = new Set<string>();
    let rootCausalId: string | undefined;
    if (conversationView) {
      if (rootAnchor?.kind === 'bot_bubble') {
        const rootIdx = conversationView.indexOf(rootAnchor.turnId);
        const rootRow = rootIdx >= 0 ? conversationView.index(rootIdx) : undefined;
        rootCausalId = resolveAssistantCausalTurnId(rootAnchor.turnId, rootRow?.userTurnId);
      }
      for (let i = loadedStart(conversationView); i < conversationView.turnCount; i += 1) {
        const row = conversationView.index(i);
        if (row?.id && matchesThreadDirectoryRow(row, canonicalRootId, rootAnchor)) {
          ids.push(row.id);
          idSet.add(row.id);
        }
      }
    }
    return { scannedTurnIds: ids, scannedTurnIdSet: idSet, scannedRootCausalId: rootCausalId };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canonicalRootId,
    conversationView,
    directoryMatchVersion,
    rootAnchor,
    structureVersion,
    turnCount,
  ]);

  const scannedMatchRef = useRef({ ids: scannedTurnIdSet, rootCausalId: scannedRootCausalId });
  useEffect(() => {
    scannedMatchRef.current = { ids: scannedTurnIdSet, rootCausalId: scannedRootCausalId };
  }, [scannedRootCausalId, scannedTurnIdSet]);

  useEffect(() => {
    if (!conversationView) return undefined;
    return conversationView.subscribe((change) => {
      if (change.kind !== 'changed') return;
      const changedIds =
        change.indexIds && change.indexIds.length > 0
          ? [...change.ids, ...change.indexIds]
          : change.ids;
      if (changedIds.length === 0) return;
      const { ids: currentIds, rootCausalId: currentCausalId } = scannedMatchRef.current;
      for (const id of changedIds) {
        const idx = conversationView.indexOf(id);
        const row = idx >= 0 ? conversationView.index(idx) : undefined;
        if (
          rootAnchor?.kind === 'bot_bubble' &&
          id === rootAnchor.turnId &&
          resolveAssistantCausalTurnId(rootAnchor.turnId, row?.userTurnId) !== currentCausalId
        ) {
          setDirectoryMatchVersion((v) => v + 1);
          return;
        }
        if (matchesThreadDirectoryRow(row, canonicalRootId, rootAnchor) !== currentIds.has(id)) {
          setDirectoryMatchVersion((v) => v + 1);
          return;
        }
      }
    });
  }, [canonicalRootId, conversationView, rootAnchor]);

  const indexedTurnIds = threadIndex?.turnIdsByRootId.get(canonicalRootId);
  const targetTurnIds = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const push = (id: string | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      list.push(id);
    };
    if (rootAnchor && rootAnchor.kind !== 'inbox_card') {
      if (rootAnchor.kind === 'bot_bubble') {
        const causalId =
          scannedRootCausalId ?? resolveAssistantCausalTurnId(rootAnchor.turnId, undefined);
        if (causalId) push(causalId);
        push(rootAnchor.turnId);
      } else {
        push(rootAnchor.turnId);
        push(`assistant:${rootAnchor.turnId}`);
      }
    }
    for (const id of indexedTurnIds ?? []) {
      push(id);
    }
    for (const id of scannedTurnIds) {
      push(id);
    }
    return list;
  }, [indexedTurnIds, rootAnchor, scannedRootCausalId, scannedTurnIds]);

  const targetTurnIdsKey = targetTurnIds.join('\n');

  useEffect(() => {
    if (!conversationView || targetTurnIds.length === 0) return undefined;
    const leases: Array<{ release(): void }> = [];
    for (const turnId of targetTurnIds) {
      const idx = conversationView.indexOf(turnId);
      if (idx >= 0) {
        leases.push(conversationView.acquireRange(idx, idx + 1));
      } else if (conversationView.hasMoreOlder && conversationView.acquireDirectory) {
        leases.push(conversationView.acquireDirectory(turnId));
      }
    }
    return () => {
      for (const lease of leases) lease.release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationView, structureVersion, targetTurnIdsKey]);

  const filteredItems = useMemo<ChatStreamItem[]>(() => {
    if (!conversationView) {
      if (!fallbackItems) return [];
      return filterThreadStreamItems(fallbackItems, canonicalRootId).map((item, idx) => ({
        ...item,
        turnIndex: idx,
      }));
    }

    const indices: number[] = [];
    const seenIndices = new Set<number>();
    for (const turnId of targetTurnIds) {
      const idx = conversationView.indexOf(turnId);
      if (idx >= 0 && !seenIndices.has(idx)) {
        seenIndices.add(idx);
        indices.push(idx);
      }
    }
    indices.sort((a, b) => a - b);

    const hydratedEntries = indices
      .map((idx) => conversationView.turn(idx))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
    const rawItems = streamItemsFromBotHistory(coordinatorSessionId, hydratedEntries);

    return filterThreadStreamItems(rawItems, canonicalRootId).map((item, idx) => ({
      ...item,
      turnIndex: idx,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canonicalRootId,
    coordinatorSessionId,
    conversationView,
    fallbackItems,
    targetTurnIds,
    viewVersion,
  ]);

  const threadMessages = useMemo(
    () => filteredItems.flatMap((item) => (item.type === 'message' ? [item.message] : [])),
    [filteredItems]
  );

  const linkedTasks = useMemo(
    () => dedupeThreadLinkedTasks(collectThreadLinkedSessionIds(threadMessages), tasks),
    [tasks, threadMessages]
  );

  const defaultRootReplyRef = useMemo<BotReplyRef | null>(() => {
    if (!rootAnchor || rootAnchor.kind === 'inbox_card') return null;
    const rootMsg = threadMessages.find((msg) => msg.id === rootAnchor.turnId);
    let previewSource = previewHint ?? '';
    if (rootMsg) {
      if (rootAnchor.kind === 'bot_bubble') {
        const bubble = rootMsg.items.find(
          (entry) => entry.type === 'bot_message' && entry.id === rootAnchor.bubbleId
        );
        if (bubble && bubble.type === 'bot_message') {
          previewSource = bubble.body;
        }
      } else {
        const text = readMessagePlainText(rootMsg);
        if (text) previewSource = text;
      }
    }
    return createBotReplyRef({
      target: rootAnchor,
      existingThreadRootId: canonicalRootId,
      author: rootAnchor.kind === 'bot_bubble' ? 'bot' : 'user',
      text: previewSource,
    });
  }, [canonicalRootId, previewHint, rootAnchor, threadMessages]);

  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const threadMemoryScope = `${coordinatorSessionId}:${canonicalRootId}`;
  const threadStorageScope = workspaceId ? `${workspaceId}:${threadMemoryScope}` : null;
  const [subReplyTarget, setSubReplyTargetState] = useState<BotReplyRef | null>(
    () => readBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId).subReplyTarget
  );
  const [promptValue, setPromptValueState] = useState(
    () => readBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId).prompt
  );
  const [activeThreadScope, setActiveThreadScope] = useState(threadMemoryScope);
  const [hydratedThreadStorageScope, setHydratedThreadStorageScope] = useState<string | null>(
    threadStorageScope
  );
  if (activeThreadScope !== threadMemoryScope) {
    const nextDraft = readBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId);
    setActiveThreadScope(threadMemoryScope);
    setHydratedThreadStorageScope(threadStorageScope);
    setSubReplyTargetState(nextDraft.subReplyTarget);
    setPromptValueState(nextDraft.prompt);
  } else if (threadStorageScope && hydratedThreadStorageScope !== threadStorageScope) {
    setHydratedThreadStorageScope(threadStorageScope);
    if (!promptValue && !subReplyTarget) {
      const restoredDraft = readBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId);
      if (restoredDraft.prompt || restoredDraft.subReplyTarget) {
        setSubReplyTargetState(restoredDraft.subReplyTarget);
        setPromptValueState(restoredDraft.prompt);
      }
    }
  }
  const [submitting, setSubmitting] = useState(false);
  const promptRef = useRef<ComposerInputElement | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const latestDraftRef = useRef({ prompt: promptValue, subReplyTarget });

  useEffect(() => {
    latestDraftRef.current = { prompt: promptValue, subReplyTarget };
  }, [promptValue, subReplyTarget]);

  const schedulePromptFocus = useCallback(() => {
    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      promptRef.current?.focus();
    });
  }, []);

  useEffect(
    () => () => {
      if (focusRafRef.current !== null) {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    },
    []
  );

  const setPromptValue = useCallback(
    (nextPrompt: string) => {
      const nextDraft = {
        prompt: nextPrompt,
        subReplyTarget: latestDraftRef.current.subReplyTarget,
      };
      latestDraftRef.current = nextDraft;
      setPromptValueState(nextPrompt);
      writeBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId, nextDraft);
    },
    [canonicalRootId, coordinatorSessionId, workspaceId]
  );

  const setSubReplyTarget = useCallback(
    (nextTarget: BotReplyRef | null) => {
      const nextDraft = { prompt: latestDraftRef.current.prompt, subReplyTarget: nextTarget };
      latestDraftRef.current = nextDraft;
      setSubReplyTargetState(nextTarget);
      writeBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId, nextDraft);
    },
    [canonicalRootId, coordinatorSessionId, workspaceId]
  );

  const handleReplyInsideThread = useCallback(
    (reply: BotReplyRef) => {
      setSubReplyTarget({
        ...reply,
        threadRootId: canonicalRootId,
      });
      schedulePromptFocus();
    },
    [canonicalRootId, schedulePromptFocus, setSubReplyTarget]
  );

  useEffect(() => {
    if (!prefillBridgeRef) return undefined;
    prefillBridgeRef.current = (prompt: string, reply: BotReplyRef) => {
      const nextTarget: BotReplyRef = {
        ...reply,
        threadRootId: canonicalRootId,
      };
      const nextDraft = { prompt, subReplyTarget: nextTarget };
      latestDraftRef.current = nextDraft;
      setSubReplyTargetState(nextTarget);
      setPromptValueState(prompt);
      writeBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId, nextDraft);
      schedulePromptFocus();
    };
    return () => {
      prefillBridgeRef.current = null;
    };
  }, [canonicalRootId, coordinatorSessionId, prefillBridgeRef, schedulePromptFocus, workspaceId]);

  const effectiveReplyRef = subReplyTarget ?? defaultRootReplyRef;
  const canSend = Boolean(
    onSendReply && effectiveReplyRef && promptValue.trim().length > 0 && !submitting
  );

  const handleSend = useCallback(async () => {
    const trimmed = promptValue.trim();
    if (!trimmed || !onSendReply || !effectiveReplyRef || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onSendReply(trimmed, effectiveReplyRef);
      if (ok !== false) {
        const emptyDraft = { prompt: '', subReplyTarget: null };
        latestDraftRef.current = emptyDraft;
        setPromptValueState('');
        setSubReplyTargetState(null);
        writeBotThreadDraft(workspaceId, coordinatorSessionId, canonicalRootId, emptyDraft);
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    canonicalRootId,
    coordinatorSessionId,
    effectiveReplyRef,
    onSendReply,
    promptValue,
    submitting,
    workspaceId,
  ]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<ComposerInputElement>) => {
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !isImeComposingKeyboardEvent(event)
      ) {
        event.preventDefault();
        void handleSend();
      }
    },
    [handleSend]
  );

  const threadIsActivelyWorking = useMemo(() => {
    const lastMsg = threadMessages.at(-1);
    if (!lastMsg) return false;
    if (lastMsg.role === 'assistant') {
      return lastMsg.finished !== true && typeof lastMsg.endedAt !== 'number';
    }
    if (lastMsg.role === 'user') {
      if (!conversationView) return Boolean(agentActivityLabel);
      const lastGlobalRow =
        conversationView.turnCount > 0
          ? conversationView.index(conversationView.turnCount - 1)
          : undefined;
      return Boolean(agentActivityLabel && lastGlobalRow?.id === lastMsg.id);
    }
    return false;
  }, [agentActivityLabel, conversationView, threadMessages]);

  const threadActivityLabel = threadIsActivelyWorking ? agentActivityLabel : null;

  const coordinatorMeta = useAtomValue(
    sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId))
  );
  const botProfile = useBotProfileForSession(coordinatorMeta, coordinatorSessionId);
  const botName = botProfile?.name ?? DEFAULT_BOT_NAME;
  const botAvatarUrl = botProfile?.avatarUrl ?? null;
  const { readBubbleKeys, toggleBubbleRead } = useBotReadBubbles(coordinatorSessionId);

  const nestedConversationValue = useMemo<BotConversationValue>(
    () => ({
      tasks,
      botName,
      botAvatarUrl,
      openTask: onOpenTask,
      openExternalLink: onOpenExternalLink,
      activeThreadRootId: canonicalRootId,
      onReplyToBubble: onSendReply ? handleReplyInsideThread : undefined,
      preferredMergeMethod,
      supportedActionCommands,
      onExecuteBubbleAction,
      onDismissBubbleCard,
      readBubbleKeys,
      onToggleBubbleRead: toggleBubbleRead,
    }),
    [
      botAvatarUrl,
      botName,
      canonicalRootId,
      handleReplyInsideThread,
      onDismissBubbleCard,
      onExecuteBubbleAction,
      onOpenExternalLink,
      onOpenTask,
      onSendReply,
      preferredMergeMethod,
      readBubbleKeys,
      supportedActionCommands,
      tasks,
      toggleBubbleRead,
    ]
  );

  const threadStreamSessionId = `${coordinatorSessionId}#thread:${canonicalRootId}` as SessionId;

  const emptyStateNode = useMemo(
    () => (
      <div {...stylex.props(styles.emptyState)}>
        <Spinner size="small" />
        <span>{t('bot.thread.empty', 'Loading thread…')}</span>
      </div>
    ),
    [t]
  );

  return (
    <BotConversationPreviewProvider value={nestedConversationValue}>
      <SessionConversationPage
        className={stylex.props(styles.fullHeight).className}
        subHeaderSlot={
          linkedTasks.length > 0 ? (
            <div {...stylex.props(styles.linkedHeader)} data-coordinator-thread-linked-bar="">
              <span {...stylex.props(styles.linkedLabel)}>
                {t('bot.thread.linkedTasks', 'Linked conversations')}
              </span>
              {linkedTasks.map(({ key, sessionId, task }) => (
                <ThreadLinkedTaskItem
                  key={key}
                  sessionId={sessionId}
                  task={task}
                  onOpenTask={onOpenTask}
                  onOpenPr={onOpenPr}
                />
              ))}
            </div>
          ) : null
        }
        bodySlot={
          <SessionConversationPageBody
            streamSlot={
              <BotMessageStream
                sessionId={coordinatorSessionId}
                streamKey={threadStreamSessionId}
                items={filteredItems}
                emptyState={emptyStateNode}
                isVisible={isVisible}
                agentActivityLabel={threadActivityLabel}
                agentActivityTone={agentActivityTone}
                conversationFontSize={conversationFontSize}
                showSenderIdentity={showSenderIdentity}
                onNavigateSession={onNavigateSession}
                className={stylex.props(styles.fullHeight).className}
              />
            }
            composerSlot={
              onSendReply ? (
                <div
                  {...stylex.props(styles.composerContainer)}
                  data-coordinator-thread-composer=""
                >
                  <ConversationColumn>
                    <ChatComposer
                      tone={composerTone}
                      variant="session"
                      currentSessionId={coordinatorSessionId}
                      botMentionScope={botMentionScope}
                      promptRef={promptRef}
                      promptValue={promptValue}
                      onPromptChange={setPromptValue}
                      onPromptKeyDown={handleComposerKeyDown}
                      promptPlaceholder={t('bot.thread.composerPlaceholder', 'Reply in thread…')}
                      promptDisabled={submitting}
                      promptRows={1}
                      autoResize
                      maxRows={8}
                      replyBanner={
                        subReplyTarget ? (
                          <BotComposerReplyBanner
                            reply={subReplyTarget}
                            onClear={() => setSubReplyTarget(null)}
                          />
                        ) : undefined
                      }
                      primaryAction={
                        <Button
                          type="button"
                          icon
                          variant="solid"
                          size="small"
                          shape="pill"
                          disabled={!canSend}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void handleSend()}
                          aria-label={t('sessions.send', 'Send')}
                          className={stylex.props(composerActionButtonTheme).className}
                          xstyle={styles.primaryAction}
                        >
                          {submitting ? (
                            <Spinner size="small" />
                          ) : (
                            <ArrowUp {...stylex.props(styles.sendIcon)} />
                          )}
                        </Button>
                      }
                    />
                  </ConversationColumn>
                </div>
              ) : null
            }
          />
        }
      />
    </BotConversationPreviewProvider>
  );
}

const noopThreadVoid = () => {};

/**
 * Leaf wrapper that subscribes to bot-task-board presence & font-size atoms locally
 * so presence ticks never re-render `BotDetail`.
 */
export function ConnectedBotThreadPanel({
  coordinatorSessionId,
  conversationFontSize,
  onOpenTask,
  onOpenPr,
  onOpenExternalLink,
  onSendReply,
  onPrefillChildSession,
  ...rest
}: Omit<
  BotThreadPanelProps,
  | 'tasks'
  | 'preferredMergeMethod'
  | 'supportedActionCommands'
  | 'onExecuteBubbleAction'
  | 'onDismissBubbleCard'
> & {
  onPrefillChildSession?: (sessionId: SessionId, prompt: string) => void;
}) {
  const tasks = useBotTasksData(coordinatorSessionId);
  const atomFontSize = useAtomValue(conversationFontSizeAtom);
  const prefillBridgeRef = useRef<((prompt: string, replyTo: BotReplyRef) => void) | null>(null);
  const sendCoordinatorPrompt = useCallback(
    async (prompt: string, replyTo: BotReplyRef) => {
      if (!onSendReply) return false;
      return Boolean(await onSendReply(prompt, replyTo));
    },
    [onSendReply]
  );
  const prefillCoordinatorPrompt = useCallback((prompt: string, replyTo: BotReplyRef) => {
    prefillBridgeRef.current?.(prompt, replyTo);
  }, []);
  const { executeBubbleAction, dismissCard, supportedCommands, preferredMergeMethod } =
    useBotActionExecutor({
      coordinatorSessionId,
      tasks,
      onOpenTask,
      onOpenPr: onOpenPr ?? noopThreadVoid,
      onOpenExternalLink,
      onSendCoordinatorPrompt: sendCoordinatorPrompt,
      onPrefillCoordinatorPrompt: prefillCoordinatorPrompt,
      onPrefillChildSession: onPrefillChildSession ?? noopThreadVoid,
    });

  return (
    <BotThreadPanel
      coordinatorSessionId={coordinatorSessionId}
      tasks={tasks}
      conversationFontSize={conversationFontSize ?? atomFontSize}
      onOpenTask={onOpenTask}
      onOpenPr={onOpenPr}
      onOpenExternalLink={onOpenExternalLink}
      onSendReply={onSendReply}
      preferredMergeMethod={preferredMergeMethod}
      supportedActionCommands={supportedCommands}
      onExecuteBubbleAction={executeBubbleAction}
      onDismissBubbleCard={dismissCard}
      prefillBridgeRef={prefillBridgeRef}
      {...rest}
    />
  );
}
