import * as stylex from '@stylexjs/stylex';
import {
  createBotReplyRef,
  DEFAULT_BOT_NAME,
  formatBotAnchorId,
  parseBotCollabResultWakePrompt,
  parseBotTriggerWakePrompt,
  parseBotWatchdogWakePrompt,
  type AgentRoleProposalMeta,
  type BotCollabRequestNoticeMeta,
  type BotTriggerReceiptMeta,
  type BotTriggerWakeHeader,
  type ClientToServer,
  type MessageContent,
  type ScheduleEditProposalMeta,
  type ScheduleProposalMeta,
  type SessionFilePayload,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  ArrowDown,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  MessageSquareReply,
} from 'lucide-react';
import {
  createContext,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { getRpcDeliveredTurnKey, rpcDeliveredTurnsAtom } from '@/atoms/session-dispatch-delivery';
import { DEFAULT_CONVERSATION_FONT_SIZE, type ConversationFontSize } from '@/atoms/settings';
import { AgentRoleProposalNotice } from '@/components/ai-gui/agent-role-proposal-notice';
import { ContainerQueryProvider } from '@/components/ai-gui/container-query-provider';
import { conversationTextFontSizeStyle } from '@/components/ai-gui/conversation-font-size-classes';
import { EngineConversationScroller } from '@/components/ai-gui/conversation-list/engine-conversation-scroller';
import type {
  ConversationListHandle,
  ConversationRowComponentProps,
  ConversationScrollerState,
} from '@/components/ai-gui/conversation-list/types';
import {
  BotDispatchedSessionList,
  getBotOperationProgressGroup,
  getOperationProgressGroupKind,
} from '@/components/ai-gui/created-session-list';
import { getCopyTextFromMessageItems } from '@/components/ai-gui/message-copy';
import {
  isMessageActionsToggleTap,
  toggleMobileMessageActions,
  useMobileMessageActionsRevealed,
} from '@/components/ai-gui/mobile-message-actions';
import { hasVisibleOperationContent } from '@/components/ai-gui/operation-completion-visibility';
import { shouldRenderSystemRowItem } from '@/components/ai-gui/message-content-guards';
import {
  ScheduleEditProposalNotice,
  ScheduleProposalNotice,
} from '@/components/schedules/schedule-proposal-notice';
import { conversationSurface } from '@/components/ai-gui/surface';
import {
  estimatePlaceholderHeight,
  TurnPlaceholderRow,
} from '@/components/ai-gui/turn-placeholder-row';
import {
  ImageGroupBubble,
  ImagePreviewDialog,
  MarkdownBlock,
  SessionChatActionContext,
  SessionFileGroup,
  SessionImagePreviewContext,
  SystemNoticeView,
  UserChatBubble,
  UserMessageAuthorSlot,
  UserMessageMetadataAuthor,
  type AgentActivityTone,
  type ChatStreamItem,
  type PlaceholderSessionItem,
  type SessionChatUser,
  type SessionMessageItem,
  type UnreadEntryAnchor,
  type VisibleTurnRange,
} from '@/components/ai-gui/view';
import { useSessionSearch } from '@/components/sessions/session-search-context';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { currentWorkspaceIdAtom } from '@/atoms';
import { useIsMobile } from '@/hooks/use-mobile';
import { writeTextToClipboard } from '@/lib/clipboard';
import type { EngineRow, EntryAnchorRequest } from '@/lib/conversation-scroll/types';
import { formatConversationTimestamp } from '@/lib/format-conversation-timestamp';
import { toIntlLocale } from '@/lib/intl-locale';
import { openExternalUrl } from '@/lib/native-browser';
import { getBotMessageSearchBlockId } from '@/lib/session-chat-search';
import {
  collectSessionImageGalleryEntries,
  findSessionImageGalleryEntryIndex,
  type SessionImageGalleryEntry,
} from '@/lib/session-image-gallery';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { withClassName } from '@/lib/stylex';
import { cn } from '@/lib/utils';
import { useTheme } from '@/theme-provider';
import { Tooltip } from '@/ui/armed-overlays';
import {
  messageActionButtonTheme,
  messageActionInkTheme,
} from '../../style/message-action-button.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeDuration, themeEasing } from '../../style/theme-scale.stylex';
import { BotProactiveCard } from './bot-action-bar';
import {
  buildLatestBotBubbleByTaskId,
  buildSupersededBotCardKeys,
  formatBotBubbleKey,
  resolveBotProactiveCard,
} from './bot-action-engine';
import { isBotAvatarStreamSeeded, seedBotAvatarStreamSnapshot } from './bot-avatar-mood';
import { BotBubbleAvatar } from './bot-bubble-avatar';
import { BotChildAttentionCards } from './bot-child-attention-cards';
import { useBotConversation } from './bot-conversation';
import { isBotReadGroupExpanded, toggleBotReadGroupExpanded } from './bot-read-bubbles';
import { BotBubbleSideActions, BotInlineQuoteChip, BotThreadReplyCountPill } from './bot-reply-ui';
import { resolveAssistantCausalTurnId } from './bot-thread-model';
import { BotCollabRequestCard } from './bot-collab-request-card';
import { BotTriggerReceiptRow } from './bot-trigger-receipt-row';
import { ConnectorBrandLogo } from './bot-triggers-panel';

const CONVERSATION_OVERSCAN = 800;
const EMPTY_GALLERY_ENTRIES: readonly SessionImageGalleryEntry[] = [];
const CONVERSATION_VIEWPORT_STYLE: CSSProperties = {
  paddingTop: 'calc(var(--conversation-top-inset, 0px) + 1.5rem)',
  paddingBottom: '1.5rem',
  paddingLeft: '0px',
  paddingRight: '0px',
};

const getTextContentFromMessageItems = (items: readonly MessageContent[]): string =>
  items
    .filter((entry): entry is Extract<MessageContent, { type: 'text' }> => entry.type === 'text')
    .map((entry) => entry.text)
    .join('\n');

export type BotUserReaction = {
  readonly emoji: string;
  readonly source: 'explicit' | 'dispatch';
};

const DEFAULT_COORDINATOR_DISPATCH_REACTION_EMOJI = '🫡';

/**
 * Resolves lightweight emoji reactions shown on user message bubbles in a Bot
 * conversation. Explicit `lody_bot_react` items always win; otherwise
 * a direct dispatch round (`operation_progress`) automatically adds a salute
 * acknowledgement onto the triggering user bubble.
 */
export function buildBotUserReactionsByTurnId(
  items: readonly ChatStreamItem[]
): ReadonlyMap<string, BotUserReaction> {
  const reactions = new Map<string, BotUserReaction>();
  let activeUserTurnId: string | null = null;

  for (const item of items) {
    if (item.type !== 'message') continue;
    const msg = item.message;
    if (msg.role === 'user') {
      const userText = getTextContentFromMessageItems(msg.items);
      const isSyntheticWake =
        Boolean(parseBotTriggerWakePrompt(userText)) ||
        Boolean(parseBotWatchdogWakePrompt(userText)) ||
        Boolean(parseBotCollabResultWakePrompt(userText));
      activeUserTurnId = isSyntheticWake ? null : msg.id;
      continue;
    }
    if (msg.role === 'assistant') {
      for (const entry of msg.items) {
        if (entry.type !== 'bot_reaction') continue;
        const emoji = entry.emoji.trim();
        if (!emoji) continue;
        const targetTurnId =
          entry.targetTurnId?.trim() ||
          resolveAssistantCausalTurnId(msg.id, msg.userTurnId) ||
          activeUserTurnId;
        if (!targetTurnId) continue;
        reactions.set(targetTurnId, { emoji, source: 'explicit' });
      }
      continue;
    }
    if (msg.role === 'system') {
      let hasWakeReceipt = false;
      let hasDispatchProgress = false;
      for (const entry of msg.items) {
        if (entry.type === 'operation_completion' || entry.type === 'operation_completion_batch') {
          hasWakeReceipt = true;
        } else if (entry.type === 'operation_progress' && entry.items.length > 0) {
          hasDispatchProgress = true;
        }
      }
      if (hasWakeReceipt) {
        activeUserTurnId = null;
      } else if (hasDispatchProgress && activeUserTurnId && !reactions.has(activeUserTurnId)) {
        reactions.set(activeUserTurnId, {
          emoji: DEFAULT_COORDINATOR_DISPATCH_REACTION_EMOJI,
          source: 'dispatch',
        });
      }
    }
  }

  return reactions;
}

const isHiddenCoordinatorSystemMessage = (message: SessionHistoryParsed): boolean => {
  let sawHiddenOperationItem = false;
  for (const entry of message.items) {
    if (entry.type === 'operation_completion' || entry.type === 'operation_completion_batch') {
      sawHiddenOperationItem = true;
      continue;
    }
    if (shouldRenderSystemRowItem(entry) && hasVisibleOperationContent(entry)) {
      return false;
    }
  }
  return sawHiddenOperationItem;
};

export type BotAssistantRowContent =
  | {
      kind: 'bot_bubble';
      entry: Extract<MessageContent, { type: 'bot_message' }>;
      itemIndex: number;
      isRunStart: boolean;
      isRead?: boolean;
    }
  | {
      kind: 'bot_read_group_header';
      groupKey: string;
      bubbleKeys: readonly string[];
      count: number;
      expanded: boolean;
    }
  | {
      kind: 'bot_card';
      entry: Extract<MessageContent, { type: 'bot_message' }>;
      itemIndex: number;
    }
  | {
      kind: 'bot_notice';
      notice: Extract<MessageContent, { type: 'system_notice' }>;
      itemIndex: number;
    };

export type BotAssistantVirtualRow = {
  type: 'assistant';
  key: string;
  messageIndex: number;
  item: SessionMessageItem;
  content: BotAssistantRowContent;
  isFirstRowForMessage: boolean;
  isLastRowForMessage: boolean;
  endsRound: boolean;
};

export type BotVirtualRow =
  | {
      type: 'message';
      key: string;
      messageIndex: number;
      item: SessionMessageItem;
    }
  | {
      type: 'local-user';
      key: string;
      messageIndex: number;
      content: ReactNode;
    }
  | {
      type: 'placeholder';
      key: string;
      messageIndex: number;
      item: PlaceholderSessionItem;
    }
  | BotAssistantVirtualRow;

function getReadCoordinatorBubbleKeyForRow(
  row: BotVirtualRow | undefined,
  readKeys: ReadonlySet<string>
): string | null {
  if (!row || row.type !== 'assistant') return null;
  if (row.content.kind !== 'bot_bubble' && row.content.kind !== 'bot_card') {
    return null;
  }
  const key = formatBotBubbleKey(row.item.message.id, row.content.entry.id);
  return readKeys.has(key) ? key : null;
}

function resolveCoordinatorBubbleRunStart(
  row: BotVirtualRow,
  prevEmittedRow: BotVirtualRow | undefined,
  readKeys: ReadonlySet<string>
): BotVirtualRow {
  if (row.type !== 'assistant' || row.content.kind !== 'bot_bubble') {
    return row;
  }
  const isRead = row.content.isRead === true;
  let prevMatchesRun = false;
  if (
    prevEmittedRow?.type === 'assistant' &&
    prevEmittedRow.item.message.id === row.item.message.id
  ) {
    if (prevEmittedRow.content.kind === 'bot_bubble') {
      prevMatchesRun = (prevEmittedRow.content.isRead === true) === isRead;
    } else if (prevEmittedRow.content.kind === 'bot_card') {
      prevMatchesRun =
        readKeys.has(
          formatBotBubbleKey(prevEmittedRow.item.message.id, prevEmittedRow.content.entry.id)
        ) === isRead;
    }
  }
  const nextIsRunStart = !prevMatchesRun;
  if (row.content.isRunStart === nextIsRunStart) {
    return row;
  }
  return {
    ...row,
    content: {
      ...row.content,
      isRunStart: nextIsRunStart,
    },
  };
}

function foldReadCoordinatorRows(
  rows: readonly BotVirtualRow[],
  readKeys: ReadonlySet<string>,
  expandedKeys: ReadonlySet<string> | undefined,
  activeSearchBlockId: string | null | undefined
): BotVirtualRow[] {
  const out: BotVirtualRow[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index]!;
    if (!getReadCoordinatorBubbleKeyForRow(row, readKeys)) {
      out.push(resolveCoordinatorBubbleRunStart(row, out[out.length - 1], readKeys));
      index += 1;
      continue;
    }

    const runRows: BotAssistantVirtualRow[] = [];
    const bubbleKeys: string[] = [];
    const seenBubbleKeys = new Set<string>();
    while (index < rows.length) {
      const candidate = rows[index]!;
      const bubbleKey = getReadCoordinatorBubbleKeyForRow(candidate, readKeys);
      if (!bubbleKey || candidate.type !== 'assistant') break;
      runRows.push(candidate);
      if (candidate.content.kind === 'bot_bubble' && !seenBubbleKeys.has(bubbleKey)) {
        seenBubbleKeys.add(bubbleKey);
        bubbleKeys.push(bubbleKey);
      }
      index += 1;
    }

    if (bubbleKeys.length === 0) {
      for (const runRow of runRows) {
        out.push(runRow);
      }
      continue;
    }

    const firstRow = runRows[0]!;
    const lastRow = runRows[runRows.length - 1]!;
    const groupKey = bubbleKeys[0]!;
    const matchesActiveSearch = Boolean(
      activeSearchBlockId &&
      runRows.some(
        (runRow) =>
          runRow.content.kind === 'bot_bubble' &&
          getBotMessageSearchBlockId(runRow.item.message.id, runRow.content.itemIndex) ===
            activeSearchBlockId
      )
    );
    const expanded = matchesActiveSearch || isBotReadGroupExpanded(bubbleKeys, expandedKeys);

    out.push({
      type: 'assistant',
      key: `coordinator-read-group:${groupKey}`,
      messageIndex: firstRow.messageIndex,
      item: firstRow.item,
      content: {
        kind: 'bot_read_group_header',
        groupKey,
        bubbleKeys,
        count: bubbleKeys.length,
        expanded,
      },
      isFirstRowForMessage: firstRow.isFirstRowForMessage,
      isLastRowForMessage: !expanded && lastRow.isLastRowForMessage,
      endsRound: !expanded && lastRow.endsRound,
    });

    if (expanded) {
      for (const runRow of runRows) {
        if (runRow.content.kind === 'bot_bubble') {
          const readRow: BotAssistantVirtualRow = {
            ...runRow,
            content: {
              ...runRow.content,
              isRead: true,
            },
          };
          out.push(resolveCoordinatorBubbleRunStart(readRow, out[out.length - 1], readKeys));
        } else {
          out.push(runRow);
        }
      }
    }
  }

  return out;
}

/**
 * Pure virtual row builder exclusively for Bot conversations.
 * Plain assistant text, thoughts, tool calls, plans, diffs, watchdog wakes,
 * and hidden operation completion receipts are omitted; only user messages,
 * trigger banners, dispatched task lists, explicit `bot_message`
 * bubbles/cards, and `system_notice` rows are emitted.
 */
export function areBotAssistantVirtualRowsEqual(
  left: BotAssistantVirtualRow,
  right: BotAssistantVirtualRow
): boolean {
  if (
    left.key !== right.key ||
    left.item !== right.item ||
    left.messageIndex !== right.messageIndex ||
    left.content.kind !== right.content.kind
  ) {
    return false;
  }
  if (left.content.kind === 'bot_bubble' && right.content.kind === 'bot_bubble') {
    return (
      left.content.itemIndex === right.content.itemIndex &&
      left.content.entry === right.content.entry
    );
  }
  if (left.content.kind === 'bot_card' && right.content.kind === 'bot_card') {
    return (
      left.content.itemIndex === right.content.itemIndex &&
      left.content.entry === right.content.entry
    );
  }
  if (
    left.content.kind === 'bot_read_group_header' &&
    right.content.kind === 'bot_read_group_header'
  ) {
    return (
      left.content.expanded === right.content.expanded &&
      left.content.count === right.content.count &&
      left.content.groupKey === right.content.groupKey
    );
  }
  return false;
}

export function buildBotVirtualRows({
  items,
  activeSearchBlockId,
  readCoordinatorBubbleKeys,
  expandedReadCoordinatorBubbleKeys,
}: {
  items: readonly ChatStreamItem[];
  activeSearchBlockId?: string | null;
  readCoordinatorBubbleKeys?: ReadonlySet<string>;
  expandedReadCoordinatorBubbleKeys?: ReadonlySet<string>;
}): BotVirtualRow[] {
  const rows: BotVirtualRow[] = [];

  for (let position = 0; position < items.length; position += 1) {
    const item = items[position]!;
    if (item.type === 'empty') continue;
    if (item.type === 'placeholder') {
      rows.push({
        type: 'placeholder',
        key: item.row.id,
        messageIndex: item.turnIndex,
        item,
      });
      continue;
    }

    const messageIndex = item.turnIndex;
    const msg = item.message;
    if (msg.role === 'user') {
      const userText = getTextContentFromMessageItems(msg.items);
      if (parseBotWatchdogWakePrompt(userText) || parseBotCollabResultWakePrompt(userText)) {
        continue;
      }
      rows.push({
        type: 'message',
        key: msg.id,
        messageIndex,
        item,
      });
      continue;
    }

    if (msg.role === 'system') {
      if (isHiddenCoordinatorSystemMessage(msg)) {
        continue;
      }
      const progressGroup = getBotOperationProgressGroup(msg);
      if (progressGroup) {
        const groupedItems = [item];
        while (position + 1 < items.length) {
          const next = items[position + 1];
          if (
            next?.type !== 'message' ||
            next.sessionId !== item.sessionId ||
            getBotOperationProgressGroup(next.message)?.kind !== progressGroup.kind
          ) {
            break;
          }
          groupedItems.push(next);
          position += 1;
        }
        rows.push({
          type: 'message',
          key: msg.id,
          messageIndex,
          item:
            groupedItems.length === 1
              ? item
              : {
                  ...item,
                  message: {
                    ...msg,
                    items: groupedItems.flatMap((entry) => entry.message.items),
                  },
                },
        });
        continue;
      }
      const hasOtherVisible = msg.items.some(
        (entry) =>
          shouldRenderSystemRowItem(entry) &&
          hasVisibleOperationContent(entry) &&
          entry.type !== 'operation_completion' &&
          entry.type !== 'operation_completion_batch'
      );
      if (!hasOtherVisible) continue;
      rows.push({
        type: 'message',
        key: msg.id,
        messageIndex,
        item,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const nextItem = items[position + 1];
      const endsRound =
        !nextItem ||
        (nextItem.type === 'message' && nextItem.message.role === 'user') ||
        (nextItem.type === 'placeholder' && nextItem.row.role === 'user');
      const coordinatorEntries: Array<{
        key: string;
        content: BotAssistantRowContent;
      }> = [];
      let hasRunStart = false;
      msg.items.forEach((entry, itemIndex) => {
        if (entry.type === 'bot_message') {
          const hasBubbleBody =
            entry.body.trim().length > 0 ||
            (entry.images?.length ?? 0) > 0 ||
            (entry.files?.length ?? 0) > 0;
          const hasCardPayload = Boolean(entry.card) || (entry.actions?.length ?? 0) > 0;
          if (hasBubbleBody) {
            coordinatorEntries.push({
              key: `assistant:${msg.id}:bubble:${entry.id ?? itemIndex}`,
              content: {
                kind: 'bot_bubble',
                entry,
                itemIndex,
                isRunStart: !hasRunStart,
              },
            });
            hasRunStart = true;
          }
          if (hasCardPayload) {
            coordinatorEntries.push({
              key: `assistant:${msg.id}:card:${entry.id ?? itemIndex}`,
              content: {
                kind: 'bot_card',
                entry,
                itemIndex,
              },
            });
          }
        } else if (entry.type === 'system_notice') {
          coordinatorEntries.push({
            key: `${msg.id}:coord-notice:${entry.name}:${itemIndex}`,
            content: {
              kind: 'bot_notice',
              notice: entry,
              itemIndex,
            },
          });
        }
      });

      coordinatorEntries.forEach((entry, index) => {
        const isLast = index === coordinatorEntries.length - 1;
        rows.push({
          type: 'assistant',
          key: entry.key,
          messageIndex,
          item,
          content: entry.content,
          isFirstRowForMessage: index === 0,
          isLastRowForMessage: isLast,
          endsRound: endsRound && isLast,
        });
      });
    }
  }

  if (readCoordinatorBubbleKeys && readCoordinatorBubbleKeys.size > 0) {
    return foldReadCoordinatorRows(
      rows,
      readCoordinatorBubbleKeys,
      expandedReadCoordinatorBubbleKeys,
      activeSearchBlockId
    );
  }
  return rows;
}

export type ActiveBotStatus = {
  readonly label: string;
  readonly tone: AgentActivityTone;
};

/**
 * Resolves the Bot's live working pill before its first bubble or while
 * `lody_bot_set_status` is active.
 */
export function resolveActiveBotStatus({
  items,
  localUserMessagesCount = 0,
  agentActivityLabel,
  agentActivityTone = 'primary',
  defaultWorkingLabel,
}: {
  items: readonly ChatStreamItem[];
  localUserMessagesCount?: number;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  defaultWorkingLabel: string;
}): ActiveBotStatus | null {
  if (agentActivityTone === 'warning' && agentActivityLabel) {
    return { label: agentActivityLabel, tone: 'warning' };
  }
  if (!agentActivityLabel) {
    return null;
  }
  if (localUserMessagesCount > 0) {
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }

  let unfinishedAssistant: SessionHistoryParsed | null = null;
  let sawFinishedAssistant = false;
  let sawWakeAfterFinishedAssistant = false;

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const candidate = items[i];
    if (!candidate || candidate.type !== 'message') continue;
    const msg = candidate.message;
    if (msg.role === 'user') {
      break;
    }
    if (msg.role === 'assistant') {
      if (msg.finished !== true && typeof msg.endedAt !== 'number') {
        unfinishedAssistant = msg;
      } else {
        sawFinishedAssistant = true;
      }
      break;
    }
    if (msg.role === 'system') {
      const isWakeReceipt = msg.items.some(
        (item) => item.type === 'operation_completion' || item.type === 'operation_completion_batch'
      );
      if (isWakeReceipt) {
        sawWakeAfterFinishedAssistant = true;
      }
    }
  }

  if (!unfinishedAssistant) {
    if (sawFinishedAssistant && !sawWakeAfterFinishedAssistant) {
      return null;
    }
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }

  let explicitStatus: string | null = null;
  let hasStatusEntry = false;
  let hasVisibleCoordinatorMessage = false;
  for (let i = unfinishedAssistant.items.length - 1; i >= 0; i -= 1) {
    const entry = unfinishedAssistant.items[i];
    if (!entry) continue;
    if (!hasStatusEntry && entry.type === 'bot_status') {
      hasStatusEntry = true;
      explicitStatus = entry.status.trim() || null;
    }
    if (
      !hasVisibleCoordinatorMessage &&
      entry.type === 'bot_message' &&
      (entry.body.trim().length > 0 ||
        (entry.images?.length ?? 0) > 0 ||
        (entry.files?.length ?? 0) > 0 ||
        Boolean(entry.card) ||
        (entry.actions?.length ?? 0) > 0)
    ) {
      hasVisibleCoordinatorMessage = true;
    }
  }

  if (explicitStatus) {
    return { label: explicitStatus, tone: agentActivityTone };
  }
  if (!hasVisibleCoordinatorMessage) {
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }
  return null;
}

const CoordinatorStreamLatestBubbleContext = createContext<ReadonlyMap<string, string> | undefined>(
  undefined
);
const CoordinatorSupersededCardsContext = createContext<ReadonlySet<string> | undefined>(undefined);
export const BotUserReactionsContext = createContext<
  ReadonlyMap<string, BotUserReaction> | undefined
>(undefined);

const coordinatorDotWave = stylex.keyframes({
  '0%, 80%, 100%': { opacity: 0.3, transform: 'scale(0.85)' },
  '40%': { opacity: 1, transform: 'scale(1.12)' },
});

const triggerWakeStyles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100%',
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  topRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  leftGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  iconBox: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    borderRadius: radius.medium,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    flexShrink: 0,
  },
  titleText: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metaGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 20,
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.secondaryLabel,
    fontSize: 11,
    fontWeight: 500,
  },
  badgeDelegate: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    color: colors.accent,
  },
  timeLabel: {
    fontSize: 11,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  eventsList: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
  },
  eventChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    maxWidth: '100%',
    paddingBlock: 3,
    paddingInline: 8,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    color: colors.label,
    fontSize: 12,
    cursor: 'pointer',
  },
  eventChipStatic: {
    backgroundColor: 'transparent',
    cursor: 'default',
  },
  eventChipText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: 360,
  },
});

const styles = stylex.create({
  streamRoot: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  emptyStreamScroll: {
    flex: '1 1 0%',
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
  conversationViewport: {
    height: '100%',
    width: '100%',
    overflowY: 'auto',
    overflowX: 'hidden',
  },
  topFade: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 24,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to bottom, ${colors.background}, transparent)`,
    zIndex: 4,
  },
  bottomFade: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 36,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to top, ${colors.background}, transparent)`,
    zIndex: 4,
  },
  scrollToLatestWrap: {
    position: 'absolute',
    bottom: space[3],
    left: 0,
    right: 0,
    zIndex: 10,
    pointerEvents: 'none',
  },
  scrollToLatestInner: {
    display: 'flex',
    justifyContent: 'center',
  },
  scrollToLatestBtn: {
    pointerEvents: 'auto',
    borderRadius: radius.full,
    boxShadow: shadow.medium,
  },
  scrollToLatestDark: {
    backgroundColor: colors.elevatedBackground,
  },
  scrollIcon: {
    width: 14,
    height: 14,
  },
  rowMessageWrap: {
    minWidth: 0,
  },
  columnGap2: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  userRowEnd: {
    display: 'flex',
    justifyContent: 'flex-end',
    width: '100%',
    minWidth: 0,
  },
  userBubbleStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: space[1],
  },
  userActionsRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    paddingTop: 4,
  },
  userActionDesktop: {
    opacity: {
      default: 0,
      ':focus-visible': 1,
      [stylex.when.ancestor(':hover')]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
  },
  userReactionRow: {
    position: 'relative',
    zIndex: 1,
    alignSelf: 'flex-start',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    marginTop: -9,
    marginInlineStart: -10,
    pointerEvents: 'none',
  },
  userReactionPill: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    height: 22,
    paddingInline: 7,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: colors.elevatedBackground,
    boxShadow: `0 0 0 2px ${colors.background}, ${shadow.card}`,
    pointerEvents: 'auto',
    userSelect: 'none',
  },
  userReactionPillWithAvatar: {
    paddingInlineStart: 4,
    paddingInlineEnd: 7,
  },
  userReactionAvatar: {
    width: 14,
    height: 14,
    borderRadius: radius.full,
    objectFit: 'cover',
    flexShrink: 0,
  },
  userReactionEmoji: {
    fontSize: 13,
    lineHeight: 1,
  },
  iconSm: {
    width: 13,
    height: 13,
    flexShrink: 0,
  },
  iconPrimary: {
    color: themeColors.primary,
  },
  iconMuted: {
    color: themeColors.mutedForeground,
  },
  userMessagePad: {
    paddingTop: space[3],
    paddingBottom: space[3],
  },
  systemStripPad: {
    paddingBlock: 6,
  },
  siblingGap: {
    paddingTop: 6,
    paddingBottom: 0,
  },
  readGroupGap: {
    paddingTop: 4,
    paddingBottom: 0,
  },
  cardGap: {
    paddingTop: space[2],
    paddingBottom: 0,
  },
  firstRow: {
    paddingTop: space[3],
  },
  lastRow: {
    paddingBottom: space[2],
  },
  roundLastRow: {
    paddingBottom: 20,
  },
  readGroupRail: {
    display: 'flex',
    alignItems: 'center',
    paddingInlineStart: 42,
  },
  readGroupButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    marginInlineStart: -8,
    paddingBlock: 4,
    paddingInline: 8,
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.secondaryLabel,
    },
    fontFamily: 'inherit',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.pro,
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 4,
    width: '100%',
  },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    gap: 10,
    width: '100%',
  },
  avatarSpacer: {
    width: 32,
    flexShrink: 0,
  },
  contentColumn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 4,
    minWidth: 0,
    flex: '1 1 0%',
  },
  runMeta: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[1.5],
    minHeight: 18,
    paddingInlineStart: 2,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  runName: {
    fontWeight: 500,
    color: colors.label,
  },
  runTime: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  bubbleRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    width: '100%',
  },
  bubbleInnerStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    gap: space[2],
  },
  bubble: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  bubbleRead: {
    backgroundColor: colors.wellBackground,
    boxShadow: 'none',
  },
  bubbleRunStart: {
    borderStartStartRadius: radius.mini,
  },
  bubbleWithOptions: {
    flex: '1 1 0%',
  },
  sideActionsSlot: {
    boxSizing: 'border-box',
    display: 'flex',
    justifyContent: 'flex-end',
    flexShrink: 0,
    minWidth: {
      default: 0,
      '@media (min-width: 640px)': 101,
    },
    paddingInlineStart: space[2],
  },
  replyPillRow: {
    display: 'flex',
    alignItems: 'center',
    paddingInline: 2,
  },
  avatarAlignedSlot: {
    boxSizing: 'border-box',
    width: '100%',
    paddingInlineStart: 42,
    paddingInlineEnd: {
      default: 0,
      '@media (min-width: 640px)': 101,
    },
  },
  workingRow: {
    paddingTop: space[2],
    paddingBottom: space[3],
  },
  workingRail: {
    paddingInlineStart: 42,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '88%',
    paddingBlock: 4,
    paddingInline: 2,
  },
  dots: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  dot: {
    width: 5,
    height: 5,
    borderRadius: radius.full,
    animationName: coordinatorDotWave,
    animationDuration: '1.3s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-in-out',
    '@media (prefers-reduced-motion: reduce)': {
      animationPlayState: 'paused',
      opacity: 0.75,
      transform: 'none',
    },
  },
  dotPrimary: {
    backgroundColor: colors.accent,
  },
  dotWarning: {
    backgroundColor: colors.warning,
  },
  dotDelay1: {
    animationDelay: '0.18s',
  },
  dotDelay2: {
    animationDelay: '0.36s',
  },
  statusLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  statusWarning: {
    color: colors.warning,
  },
});

export function BotTriggerWakeBanner({
  header,
  timestampLabel,
}: {
  header: BotTriggerWakeHeader;
  timestampLabel?: string;
}) {
  const { t } = useTranslation();
  const isDelegate = header.policyMode === 'auto_delegate';
  return (
    <div {...stylex.props(triggerWakeStyles.card)} data-testid="coordinator-trigger-wake-banner">
      <div {...stylex.props(triggerWakeStyles.topRow)}>
        <div {...stylex.props(triggerWakeStyles.leftGroup)}>
          <span {...stylex.props(triggerWakeStyles.iconBox)}>
            <ConnectorBrandLogo pluginId={header.pluginId} size={14} />
          </span>
          <span {...stylex.props(triggerWakeStyles.titleText)}>{header.title}</span>
          <span {...stylex.props(triggerWakeStyles.badge)}>
            {t('bot.triggers.wakeEventCount', '{{count}} event(s)', {
              count: header.eventCount,
            })}
          </span>
        </div>
        <div {...stylex.props(triggerWakeStyles.metaGroup)}>
          <span
            {...stylex.props(
              triggerWakeStyles.badge,
              isDelegate && triggerWakeStyles.badgeDelegate
            )}
          >
            {isDelegate
              ? t('bot.triggers.policy.badgeDelegate', 'Auto-delegate')
              : t('bot.triggers.policy.badgeNotify', 'Notify only')}
          </span>
          {timestampLabel ? (
            <span {...stylex.props(triggerWakeStyles.timeLabel)}>{timestampLabel}</span>
          ) : null}
        </div>
      </div>
      {header.events.length > 0 ? (
        <div {...stylex.props(triggerWakeStyles.eventsList)}>
          {header.events.map((ev, idx) => {
            const label = ev.label ? `${ev.label} · ${ev.title}` : ev.title;
            const url = ev.url;
            return url ? (
              <button
                key={`${ev.eventKind}:${idx}`}
                type="button"
                onClick={() => {
                  void openExternalUrl(url);
                }}
                {...stylex.props(triggerWakeStyles.eventChip)}
              >
                <span {...stylex.props(triggerWakeStyles.eventChipText)}>{label}</span>
              </button>
            ) : (
              <div
                key={`${ev.eventKind}:${idx}`}
                {...stylex.props(triggerWakeStyles.eventChip, triggerWakeStyles.eventChipStatic)}
              >
                <span {...stylex.props(triggerWakeStyles.eventChipText)}>{label}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function CoordinatorReadGroupRow({
  groupKey,
  count,
  expanded,
  onToggleExpanded,
}: {
  groupKey: string;
  count: number;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { t } = useTranslation();
  const label =
    count === 1
      ? t('bot.reply.readGroupCountOne', {
          count,
          defaultValue: '{{count}} read message',
        })
      : t('bot.reply.readGroupCountMany', {
          count,
          defaultValue: '{{count}} read messages',
        });

  return (
    <div {...stylex.props(styles.readGroupRail)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggleExpanded}
        data-coordinator-read-group-header={groupKey}
        data-coordinator-read-group-count={String(count)}
        {...stylex.props(styles.readGroupButton)}
      >
        <CheckCheck size={13} aria-hidden="true" />
        <span>{label}</span>
        {expanded ? (
          <ChevronDown size={13} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export function BotReplyBubble({
  messageId,
  entry,
  itemIndex,
  isRunStart,
  isRead = false,
  onToggleRead,
  fallbackTimestamp,
  sessionId,
  onFilePathClick,
  conversationFontSize,
}: {
  messageId: string;
  entry: Extract<MessageContent, { type: 'bot_message' }>;
  itemIndex: number;
  isRunStart: boolean;
  isRead?: boolean;
  onToggleRead?: (bubbleKey: string) => void;
  fallbackTimestamp?: string;
  sessionId: SessionId;
  onFilePathClick?: (filePath: string) => void;
  conversationFontSize: ConversationFontSize;
}) {
  const coordinator = useBotConversation();
  const { i18n } = useTranslation();
  const isMobile = useIsMobile();
  const [isBubbleHovered, setIsBubbleHovered] = useState(false);
  const timestampLabel = isRunStart
    ? formatConversationTimestamp(entry.createdAt ?? fallbackTimestamp, {
        locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
      })
    : null;
  const bubbleRef = useRef<HTMLDivElement>(null);
  const sideActionsRef = useRef<HTMLDivElement>(null);
  const hasBody = entry.body.trim().length > 0;
  const hasImages = (entry.images?.length ?? 0) > 0;
  const hasFiles = (entry.files?.length ?? 0) > 0;
  const hasCardPayload = Boolean(entry.card) || (entry.actions?.length ?? 0) > 0;
  const anchorId = useMemo(
    () =>
      formatBotAnchorId({
        kind: 'bot_bubble',
        turnId: messageId,
        bubbleId: entry.id,
      }),
    [entry.id, messageId]
  );
  const mobileActionsRevealed = useMobileMessageActionsRevealed(anchorId);
  const replyCount = coordinator?.activeThreadRootId
    ? 0
    : (coordinator?.replyCountByRootId?.get(anchorId) ?? 0);
  const showInlineQuote =
    Boolean(entry.replyTo) &&
    (!coordinator?.activeThreadRootId ||
      formatBotAnchorId(entry.replyTo!.target) !== coordinator.activeThreadRootId);

  const handleInteractiveEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') setIsBubbleHovered(true);
  };
  const handleInteractiveLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const nextTarget = event.relatedTarget as Node | null;
    if (
      nextTarget &&
      (bubbleRef.current?.contains(nextTarget) || sideActionsRef.current?.contains(nextTarget))
    ) {
      return;
    }
    setIsBubbleHovered(false);
  };

  const avatarScopeKey = coordinator?.activeThreadRootId
    ? `${sessionId}:thread:${coordinator.activeThreadRootId}`
    : `${sessionId}:main`;
  const bubbleKey = formatBotBubbleKey(messageId, entry.id);

  return (
    <div
      {...stylex.props(styles.column)}
      data-coordinator-reply-bubble=""
      data-coordinator-anchor-id={anchorId}
      onClick={
        isMobile
          ? (event) => {
              if (isMessageActionsToggleTap(event.target)) toggleMobileMessageActions(anchorId);
            }
          : undefined
      }
    >
      <div {...stylex.props(styles.row)}>
        {isRunStart ? (
          <BotBubbleAvatar
            scopeKey={avatarScopeKey}
            bubbleKey={bubbleKey}
            entry={entry}
            createdAt={entry.createdAt}
            avatarUrl={coordinator?.botAvatarUrl}
          />
        ) : (
          <span {...stylex.props(styles.avatarSpacer)} aria-hidden="true" />
        )}
        <div {...stylex.props(styles.contentColumn)}>
          {isRunStart ? (
            <div {...stylex.props(styles.runMeta)}>
              <span {...stylex.props(styles.runName)}>
                {coordinator?.botName ?? DEFAULT_BOT_NAME}
              </span>
              {timestampLabel ? (
                <span {...stylex.props(styles.runTime)}>{timestampLabel}</span>
              ) : null}
            </div>
          ) : null}
          <div {...stylex.props(styles.bubbleRow)}>
            <div
              ref={bubbleRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              data-coordinator-bubble-read={isRead ? '' : undefined}
              {...stylex.props(
                conversationSurface.bubble,
                styles.bubble,
                isRead && styles.bubbleRead,
                isRunStart && styles.bubbleRunStart,
                hasCardPayload && styles.bubbleWithOptions
              )}
            >
              <div {...stylex.props(styles.bubbleInnerStack)}>
                {showInlineQuote && entry.replyTo ? (
                  <BotInlineQuoteChip
                    replyTo={entry.replyTo}
                    onOpenThread={
                      coordinator?.activeThreadRootId === entry.replyTo.threadRootId
                        ? undefined
                        : coordinator?.onOpenThread
                    }
                  />
                ) : null}
                {hasBody ? (
                  <MarkdownBlock
                    text={entry.body}
                    size={conversationFontSize}
                    isStreaming={false}
                    onFilePathClick={onFilePathClick}
                    searchBlockId={getBotMessageSearchBlockId(messageId, itemIndex)}
                  />
                ) : null}
                {hasImages ? (
                  <ImageGroupBubble
                    content={{ type: 'image_group', images: entry.images! }}
                    sessionId={sessionId}
                    messageId={messageId}
                    itemIndex={itemIndex}
                    align="start"
                  />
                ) : null}
                {hasFiles ? (
                  <SessionFileGroup files={entry.files!} sessionId={sessionId} align="start" />
                ) : null}
              </div>
            </div>
            <div
              ref={sideActionsRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              {...stylex.props(styles.sideActionsSlot)}
            >
              <BotBubbleSideActions
                copyText={entry.body}
                isHovered={isBubbleHovered}
                alwaysRevealActions={isMobile && mobileActionsRevealed}
                isRead={isRead}
                onToggleRead={onToggleRead ? () => onToggleRead(bubbleKey) : undefined}
                onReply={
                  coordinator?.onReplyToBubble
                    ? () =>
                        coordinator.onReplyToBubble!(
                          createBotReplyRef({
                            target: {
                              kind: 'bot_bubble',
                              turnId: messageId,
                              bubbleId: entry.id,
                            },
                            existingThreadRootId:
                              coordinator.activeThreadRootId ?? entry.replyTo?.threadRootId,
                            author: 'bot',
                            text: entry.body,
                          })
                        )
                    : undefined
                }
              />
            </div>
          </div>
          {replyCount > 0 && coordinator?.onOpenThread ? (
            <div {...stylex.props(styles.replyPillRow)}>
              <BotThreadReplyCountPill
                count={replyCount}
                onClick={() => coordinator.onOpenThread!(anchorId, entry.body)}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function BotProactiveCardRow({
  messageId,
  entry,
}: {
  messageId: string;
  entry: Extract<MessageContent, { type: 'bot_message' }>;
}) {
  const { t } = useTranslation();
  const coordinator = useBotConversation();
  const supersededCards = useContext(CoordinatorSupersededCardsContext);
  const isSuperseded = Boolean(supersededCards?.has(formatBotBubbleKey(messageId, entry.id)));
  const resolvedCard = useMemo(
    () =>
      resolveBotProactiveCard({
        entry,
        tasksById: coordinator?.tasks ?? new Map(),
        supportedCommands: coordinator?.supportedActionCommands,
        translate: (key, fallback, options) =>
          String(t(key as never, { defaultValue: fallback, ...options } as never)),
      }),
    [coordinator?.supportedActionCommands, coordinator?.tasks, entry, t]
  );

  if (!resolvedCard) return null;

  const hasBubbleBody =
    entry.body.trim().length > 0 ||
    (entry.images?.length ?? 0) > 0 ||
    (entry.files?.length ?? 0) > 0;

  return (
    <div {...stylex.props(styles.avatarAlignedSlot)}>
      <BotProactiveCard
        card={resolvedCard}
        hasBubbleBody={hasBubbleBody}
        superseded={isSuperseded}
        onOpenTask={coordinator?.openTask}
        onOpenPr={coordinator?.openPr}
        onCustomReply={
          coordinator?.onReplyToBubble
            ? () =>
                coordinator.onReplyToBubble!(
                  createBotReplyRef({
                    target: {
                      kind: 'bot_bubble',
                      turnId: messageId,
                      bubbleId: entry.id,
                    },
                    existingThreadRootId:
                      coordinator.activeThreadRootId ?? entry.replyTo?.threadRootId,
                    author: 'bot',
                    text: entry.body || resolvedCard.title,
                  })
                )
            : undefined
        }
        onDismiss={
          coordinator?.onDismissBubbleCard
            ? () =>
                coordinator.onDismissBubbleCard!({
                  turnId: messageId,
                  bubbleId: entry.id,
                })
            : undefined
        }
        onExecuteAction={
          coordinator?.onExecuteBubbleAction
            ? (action) =>
                coordinator.onExecuteBubbleAction!({
                  turnId: messageId,
                  bubbleId: entry.id,
                  bubbleBody: entry.body || resolvedCard.title,
                  bubbleReplyTo: entry.replyTo,
                  activeThreadRootId: coordinator.activeThreadRootId,
                  cardKind: resolvedCard.kind,
                  action,
                })
            : undefined
        }
      />
    </div>
  );
}

function CoordinatorWorkingRow({
  label,
  tone = 'primary',
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
}: {
  label: string;
  tone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
}) {
  const isWarning = tone === 'warning';
  return (
    <ConversationColumn
      className={stylex.props(styles.workingRow).className}
      data-coordinator-working-row=""
    >
      <div
        style={conversationTextFontSizeStyle(conversationFontSize)}
        {...stylex.props(styles.workingRail)}
      >
        <div
          role="status"
          aria-live="polite"
          data-coordinator-working-status=""
          {...stylex.props(styles.statusPill)}
        >
          <span {...stylex.props(styles.dots)} aria-hidden="true">
            <span
              {...stylex.props(styles.dot, isWarning ? styles.dotWarning : styles.dotPrimary)}
            />
            <span
              {...stylex.props(
                styles.dot,
                isWarning ? styles.dotWarning : styles.dotPrimary,
                styles.dotDelay1
              )}
            />
            <span
              {...stylex.props(
                styles.dot,
                isWarning ? styles.dotWarning : styles.dotPrimary,
                styles.dotDelay2
              )}
            />
          </span>
          <span
            {...withClassName(
              stylex.props(styles.statusLabel, isWarning && styles.statusWarning),
              isWarning ? undefined : 'agent-shimmer'
            )}
          >
            {label}
          </span>
        </div>
      </div>
    </ConversationColumn>
  );
}

export const BotUserMessageRow = memo(function BotUserMessageRow({
  message,
  sessionId,
  user,
  showSenderIdentity = false,
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  onNavigateSession,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  user?: SessionChatUser;
  showSenderIdentity?: boolean;
  conversationFontSize?: ConversationFontSize;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const coordinator = useBotConversation();
  const copyWorkspaceId = useAtomValue(currentWorkspaceIdAtom) ?? undefined;
  const coordinatorUserReactions = useContext(BotUserReactionsContext);
  const rpcDeliveredTurns = useAtomValue(rpcDeliveredTurnsAtom);
  const [didCopy, setDidCopy] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    []
  );

  const timestampLabel = formatConversationTimestamp(message.timestamp, {
    locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
  });
  const rawText = useMemo(() => getTextContentFromMessageItems(message.items), [message.items]);
  const triggerWakeHeader = useMemo(() => parseBotTriggerWakePrompt(rawText), [rawText]);
  const watchdogWakeHeader = useMemo(() => parseBotWatchdogWakePrompt(rawText), [rawText]);
  const collabResultWakeHeader = useMemo(() => parseBotCollabResultWakePrompt(rawText), [rawText]);

  if (watchdogWakeHeader || collabResultWakeHeader) return null;
  if (triggerWakeHeader) {
    return <BotTriggerWakeBanner header={triggerWakeHeader} timestampLabel={timestampLabel} />;
  }

  const rpcDelivered = rpcDeliveredTurns.has(getRpcDeliveredTurnKey(sessionId, message.id));
  const isDelivered =
    message.status === 'seen' ||
    message.status === 'processing' ||
    message.status === 'handled' ||
    rpcDelivered ||
    message.finished === true;
  const userReaction = coordinatorUserReactions?.get(message.id);
  const userReplyTo = message.inputConfig?.replyTo;
  const userAnchorId = formatBotAnchorId({ kind: 'user_turn', turnId: message.id });
  const userReplyCount = coordinator?.activeThreadRootId
    ? 0
    : (coordinator?.replyCountByRootId?.get(userAnchorId) ?? 0);
  const showUserInlineQuote =
    Boolean(userReplyTo) &&
    (!coordinator?.activeThreadRootId ||
      formatBotAnchorId(userReplyTo!.target) !== coordinator.activeThreadRootId);

  const handleCopy = async () => {
    const text = getCopyTextFromMessageItems(message.items, copyWorkspaceId);
    if (!text) return;
    const ok = await writeTextToClipboard(text);
    if (!ok) return;
    setDidCopy(true);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setDidCopy(false);
    }, 1500);
  };

  return (
    <div
      {...stylex.props(conversationSurface.userRow, isMobile && conversationSurface.mobileUserRow)}
      data-coordinator-anchor-id={userAnchorId}
    >
      <UserMessageAuthorSlot
        author={message.author}
        user={user}
        isMobile={isMobile}
        showSenderIdentity={showSenderIdentity}
        onNavigateSession={onNavigateSession}
      />
      <div
        {...withClassName(
          stylex.props(
            stylex.defaultMarker(),
            conversationSurface.userStack,
            isMobile && conversationSurface.mobileUserStack
          ),
          'group/usermsg'
        )}
      >
        <div {...stylex.props(conversationSurface.metadata)} data-testid="user-message-metadata">
          <UserMessageMetadataAuthor
            author={message.author}
            sessionId={sessionId}
            user={user}
            showSenderIdentity={showSenderIdentity}
            isMobile={isMobile}
            onNavigateSession={onNavigateSession}
          />
          {timestampLabel ? (
            <span {...stylex.props(conversationSurface.metadataTimestamp)}>{timestampLabel}</span>
          ) : null}
          <span
            title={
              isDelivered
                ? t('sessions.sendStatus.delivered', 'Delivered')
                : t('sessions.sendStatus.sendingWithoutSize', 'Sending')
            }
          >
            {isDelivered ? (
              <CheckCircle2 {...stylex.props(styles.iconSm, styles.iconPrimary)} strokeWidth={2} />
            ) : (
              <Circle {...stylex.props(styles.iconSm, styles.iconMuted)} strokeWidth={2} />
            )}
          </span>
        </div>

        <div {...stylex.props(styles.userRowEnd)}>
          <div {...stylex.props(styles.userBubbleStack)}>
            {showUserInlineQuote && userReplyTo ? (
              <BotInlineQuoteChip
                replyTo={userReplyTo}
                onOpenThread={
                  coordinator?.activeThreadRootId === userReplyTo.threadRootId
                    ? undefined
                    : coordinator?.onOpenThread
                }
              />
            ) : null}
            <UserChatBubble
              sessionId={sessionId}
              message={message}
              conversationFontSize={conversationFontSize}
              reactionBadge={
                coordinator && userReaction ? (
                  <div
                    data-coordinator-user-reaction-row=""
                    {...stylex.props(styles.userReactionRow)}
                  >
                    <span
                      role="status"
                      data-coordinator-user-reaction={userReaction.emoji}
                      data-coordinator-user-reaction-source={userReaction.source}
                      title={t('bot.reaction.acknowledgedBy', {
                        name: coordinator.botName ?? DEFAULT_BOT_NAME,
                        defaultValue: '{{name}} acknowledged',
                      })}
                      {...stylex.props(
                        styles.userReactionPill,
                        Boolean(coordinator.botAvatarUrl) && styles.userReactionPillWithAvatar
                      )}
                    >
                      {coordinator.botAvatarUrl ? (
                        <img
                          src={coordinator.botAvatarUrl}
                          alt=""
                          aria-hidden="true"
                          {...stylex.props(styles.userReactionAvatar)}
                        />
                      ) : null}
                      <span aria-hidden="true" {...stylex.props(styles.userReactionEmoji)}>
                        {userReaction.emoji}
                      </span>
                    </span>
                  </div>
                ) : undefined
              }
            />
          </div>
        </div>

        <div {...stylex.props(styles.userActionsRow)}>
          {userReplyCount > 0 && coordinator?.onOpenThread ? (
            <BotThreadReplyCountPill
              count={userReplyCount}
              onClick={() =>
                coordinator.onOpenThread!(
                  userAnchorId,
                  getCopyTextFromMessageItems(message.items, copyWorkspaceId)
                )
              }
            />
          ) : null}
          <Tooltip.Provider>
            <Tooltip.Root>
              <Tooltip.Trigger
                delay={500}
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    icon
                    height="calc(var(--spacing) * 7)"
                    width="calc(var(--spacing) * 7)"
                    className={
                      stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                    }
                    xstyle={!isMobile ? styles.userActionDesktop : undefined}
                    onClick={() => void handleCopy()}
                    aria-label="Copy message"
                  >
                    {didCopy ? (
                      <Check {...stylex.props(styles.iconSm)} />
                    ) : (
                      <Copy {...stylex.props(styles.iconSm)} />
                    )}
                  </Button>
                }
              />
              <Tooltip.Content>
                {didCopy ? t('common.copied', 'Copied') : 'Copy message'}
              </Tooltip.Content>
            </Tooltip.Root>
          </Tooltip.Provider>
          {coordinator?.onReplyToBubble ? (
            <Tooltip.Provider>
              <Tooltip.Root>
                <Tooltip.Trigger
                  delay={500}
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      icon
                      height="calc(var(--spacing) * 7)"
                      width="calc(var(--spacing) * 7)"
                      className={
                        stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                      }
                      xstyle={!isMobile ? styles.userActionDesktop : undefined}
                      onClick={() => {
                        coordinator.onReplyToBubble!(
                          createBotReplyRef({
                            target: { kind: 'user_turn', turnId: message.id },
                            existingThreadRootId:
                              coordinator.activeThreadRootId ?? userReplyTo?.threadRootId,
                            author: 'user',
                            text: getCopyTextFromMessageItems(message.items, copyWorkspaceId),
                          })
                        );
                      }}
                      aria-label={t('bot.reply.action', 'Reply')}
                      data-user-message-reply=""
                    >
                      <MessageSquareReply {...stylex.props(styles.iconSm)} />
                    </Button>
                  }
                />
                <Tooltip.Content>{t('bot.reply.action', 'Reply')}</Tooltip.Content>
              </Tooltip.Root>
            </Tooltip.Provider>
          ) : null}
        </div>
      </div>
    </div>
  );
});

export function BotSystemMessageRow({
  message,
  sessionId,
  onNavigateSession,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const coordinator = useBotConversation();
  const coordinatorProgressGroup = getBotOperationProgressGroup(message);
  if (coordinatorProgressGroup) {
    return (
      <BotDispatchedSessionList
        cards={coordinatorProgressGroup.cards}
        kind={coordinatorProgressGroup.kind}
        onOpenTask={coordinator?.openTask}
        onNavigateSession={onNavigateSession}
      />
    );
  }
  const systemItems = message.items.flatMap((item, itemIndex) =>
    shouldRenderSystemRowItem(item) &&
    hasVisibleOperationContent(item) &&
    item.type !== 'operation_completion' &&
    item.type !== 'operation_completion_batch'
      ? [{ item, itemIndex }]
      : []
  );
  if (systemItems.length === 0) return null;

  return (
    <div {...stylex.props(styles.columnGap2)}>
      {systemItems.map(({ item, itemIndex }) =>
        item.type === 'system_notice' && item.name === 'agent_role_proposal' && item.meta ? (
          <AgentRoleProposalNotice
            key={`role-proposal-${itemIndex}`}
            meta={item.meta as AgentRoleProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' && item.name === 'schedule_proposal' && item.meta ? (
          <ScheduleProposalNotice
            key={`schedule-proposal-${itemIndex}`}
            meta={item.meta as ScheduleProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' && item.name === 'schedule_edit_proposal' && item.meta ? (
          <ScheduleEditProposalNotice
            key={`schedule-edit-proposal-${itemIndex}`}
            meta={item.meta as ScheduleEditProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' && item.name === 'bot_trigger_receipt' && item.meta ? (
          <BotTriggerReceiptRow
            key={`trigger-receipt-${itemIndex}`}
            meta={item.meta as BotTriggerReceiptMeta}
            turnId={message.id}
            onOpenTask={coordinator?.openTask}
            onNavigateSession={onNavigateSession}
          />
        ) : item.type === 'system_notice' && item.name === 'bot_collab_request' && item.meta ? (
          <BotCollabRequestCard
            key={`collab-request-${itemIndex}`}
            meta={item.meta as BotCollabRequestNoticeMeta}
          />
        ) : item.type === 'system_notice' ? (
          <SystemNoticeView
            key={`${item.name}-${itemIndex}`}
            notice={item}
            entryId={message.id}
            sessionId={sessionId}
            onNavigateSession={onNavigateSession}
          />
        ) : item.type === 'operation_progress' ? (
          <BotDispatchedSessionList
            key={item.operationId}
            kind={getOperationProgressGroupKind(item.operationKind)}
            cards={item.items.map((target) => ({
              sessionId: target.target.sessionId,
              fallbackTitle: target.label,
              status: target.status,
            }))}
            onOpenTask={coordinator?.openTask}
            onNavigateSession={onNavigateSession}
          />
        ) : null
      )}
    </div>
  );
}

const BotVirtualRowShell = forwardRef<HTMLDivElement, ConversationRowComponentProps>(
  function BotVirtualRowShell({ style, children }, ref) {
    return (
      <div ref={ref} style={style}>
        {children}
      </div>
    );
  }
);

const botEngineRowOf = (row: BotVirtualRow): EngineRow => {
  const base = {
    key: row.key,
    turnIndex: row.messageIndex,
    itemIndex: null,
    itemIdentity: null,
    firstItemIndex: null,
    placeholder: false,
    fixed: null,
  };
  switch (row.type) {
    case 'placeholder':
      return {
        ...base,
        turnId: row.item.row.id,
        placeholder: true,
        estimate: estimatePlaceholderHeight(row.item.row) + 20,
      };
    case 'local-user':
      return {
        ...base,
        turnId: row.key,
        estimate: 88,
      };
    case 'message':
      return {
        ...base,
        turnId: row.item.message.id,
        estimate: row.item.message.role === 'user' ? 88 : 56,
      };
    case 'assistant': {
      const turnId = row.item.message.id;
      const { content } = row;
      switch (content.kind) {
        case 'bot_bubble':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            itemIdentity: content.entry.id,
            firstItemIndex: content.itemIndex,
            estimate: 72,
          };
        case 'bot_read_group_header':
          return {
            ...base,
            turnId,
            estimate: 36,
          };
        case 'bot_card':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            itemIdentity: content.entry.id,
            firstItemIndex: content.itemIndex,
            estimate: 120,
          };
        case 'bot_notice':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            firstItemIndex: content.itemIndex,
            estimate: content.notice.name === 'bot_collab_request' ? 116 : 36,
          };
      }
    }
  }
};

const WORKING_ENGINE_ROW: EngineRow = {
  key: '__bot_working__',
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'agent-activity',
  estimate: 36,
};

const TRAILING_ENGINE_ROW: EngineRow = {
  key: '__bot_trailing__',
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'trailing',
  estimate: 0,
};

export interface BotMessageStreamHandle {
  scrollToBottom: () => void;
  scrollToMessage: (messageId: string) => void;
  scrollToBlock: (blockId: string) => void;
  anchorMessage: (messageId: string) => void;
  isAtBottom: () => boolean;
}

export interface BotMessageStreamProps {
  sessionId: SessionId;
  /** Optional scroller key (e.g. thread sub-stream ID) distinct from the Bot's sessionId. */
  streamKey?: SessionId;
  items: readonly ChatStreamItem[];
  initialWindowReady?: boolean;
  isVisible?: boolean;
  unreadEntry?: UnreadEntryAnchor | null;
  localUserMessages?: readonly { id: string; content: ReactNode }[];
  trailingContent?: ReactNode;
  emptyState?: ReactNode;
  user?: SessionChatUser;
  showSenderIdentity?: boolean;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  showScrollToLatest?: boolean;
  sendMessage?: (message: ClientToServer) => void;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onFilePathClick?: (filePath: string, options?: { pathKind: 'canonical' }) => void;
  onOpenHtmlFile?: (file: SessionFilePayload) => boolean;
  onOpenFileAttachment?: (file: SessionFilePayload, sessionId: SessionId) => boolean;
  onAtBottomChange?: (atBottom: boolean) => void;
  onVisibleTurnRangeChange?: (range: VisibleTurnRange) => void;
  suppressStickyAutoScrollRef?: React.RefObject<boolean>;
}

/**
 * Dedicated IM-style conversation stream for Bot sessions and Bot threads.
 * Owns bubbles, cards, emoji reactions, read-group folding, trigger wake
 * banners, dispatched task lists, and live working indicators independently
 * from the coding-session `SessionChatStreamView`.
 */
export const BotMessageStream = forwardRef<BotMessageStreamHandle, BotMessageStreamProps>(
  function BotMessageStream(
    {
      sessionId,
      streamKey,
      items,
      initialWindowReady = true,
      isVisible = true,
      unreadEntry = null,
      localUserMessages,
      trailingContent,
      emptyState,
      user,
      showSenderIdentity = false,
      agentActivityLabel = null,
      agentActivityTone = 'primary',
      conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
      className,
      xstyle,
      showScrollToLatest = true,
      sendMessage,
      onNavigateSession,
      onFilePathClick,
      onOpenHtmlFile,
      onOpenFileAttachment,
      onAtBottomChange,
      onVisibleTurnRangeChange,
      suppressStickyAutoScrollRef,
    },
    ref
  ) {
    const { t } = useTranslation();
    const { resolvedTheme } = useTheme();
    const isMobile = useIsMobile();
    const coordinator = useBotConversation();
    const search = useSessionSearch();
    const activeSearchBlockId = search?.activeBlockId ?? null;
    const scrollerSessionId = streamKey ?? sessionId;

    const listRef = useRef<ConversationListHandle>(null);
    const scrollRootRef = useRef<HTMLDivElement>(null);
    const [isScrolledFromTop, setIsScrolledFromTop] = useState(false);
    const [hasContentBelow, setHasContentBelow] = useState(false);
    const isAtBottomRef = useRef(true);

    const hasChildAttentionCards = useMemo(() => {
      if (!coordinator || coordinator.activeThreadRootId) return false;
      if ((coordinator.previewChildAttention?.length ?? 0) > 0) return true;
      for (const row of coordinator.tasks.values()) {
        if (row.bucket === 'needsYou') return true;
      }
      return false;
    }, [coordinator]);

    const effectiveTrailingContent = useMemo(
      () =>
        hasChildAttentionCards ? (
          <>
            {trailingContent}
            <BotChildAttentionCards />
          </>
        ) : (
          trailingContent
        ),
      [hasChildAttentionCards, trailingContent]
    );

    const latestCoordinatorBubbleByTaskId = useMemo(
      () => buildLatestBotBubbleByTaskId(items),
      [items]
    );
    const supersededCoordinatorCardKeys = useMemo(
      () =>
        buildSupersededBotCardKeys({
          items,
          tasksById: coordinator?.tasks,
          hasPendingLocalUserMessage: (localUserMessages?.length ?? 0) > 0,
        }),
      [coordinator?.tasks, items, localUserMessages?.length]
    );
    const coordinatorUserReactions = useMemo(() => buildBotUserReactionsByTurnId(items), [items]);

    const avatarScopeKey = coordinator?.activeThreadRootId
      ? `${sessionId}:thread:${coordinator.activeThreadRootId}`
      : `${sessionId}:main`;
    useEffect(() => {
      if (isBotAvatarStreamSeeded(avatarScopeKey)) {
        return;
      }
      seedBotAvatarStreamSnapshot(
        avatarScopeKey,
        items.flatMap((entry) => (entry.type === 'message' ? [entry.message] : [])),
        initialWindowReady
      );
    }, [avatarScopeKey, initialWindowReady, items]);

    const [expandedReadKeys, setExpandedReadKeys] = useState<ReadonlySet<string>>(() => new Set());
    const [expandedScopeId, setExpandedScopeId] = useState(scrollerSessionId);
    if (expandedScopeId !== scrollerSessionId) {
      setExpandedScopeId(scrollerSessionId);
      if (expandedReadKeys.size > 0) setExpandedReadKeys(new Set());
    }

    const handleReadGroupToggle = useCallback(
      (bubbleKeys: readonly string[], nextExpanded: boolean) => {
        setExpandedReadKeys((prev) => toggleBotReadGroupExpanded(prev, bubbleKeys, nextExpanded));
      },
      []
    );
    const coordinatorToggleRead = coordinator?.onToggleBubbleRead;
    const handleBubbleToggleRead = useCallback(
      (bubbleKey: string) => {
        setExpandedReadKeys((prev) => {
          if (!prev.has(bubbleKey)) return prev;
          const next = new Set(prev);
          next.delete(bubbleKey);
          return next;
        });
        coordinatorToggleRead?.(bubbleKey);
      },
      [coordinatorToggleRead]
    );

    const virtualRows = useMemo(() => {
      const rows = buildBotVirtualRows({
        items,
        activeSearchBlockId,
        readCoordinatorBubbleKeys: coordinator?.readBubbleKeys,
        expandedReadCoordinatorBubbleKeys: expandedReadKeys,
      });
      if (!localUserMessages?.length) return rows;
      const local = new Map(localUserMessages.map((m) => [m.id, m]));
      const merged = rows.map((row): BotVirtualRow => {
        const localMsg = local.get(row.key);
        local.delete(row.key);
        return localMsg && row.type === 'placeholder'
          ? {
              type: 'local-user',
              key: row.key,
              messageIndex: row.messageIndex,
              content: localMsg.content,
            }
          : row;
      });
      if (local.size === 0) return merged;
      let nextIndex = items.length;
      for (const localMsg of local.values()) {
        merged.push({
          type: 'local-user',
          key: localMsg.id,
          messageIndex: nextIndex++,
          content: localMsg.content,
        });
      }
      return merged;
    }, [
      activeSearchBlockId,
      coordinator?.readBubbleKeys,
      expandedReadKeys,
      items,
      localUserMessages,
    ]);

    const defaultWorkingLabel = t('bot.coordinator.defaultStatus', 'Looking into it…');
    const activeCoordinatorStatus = useMemo(
      () =>
        resolveActiveBotStatus({
          items,
          localUserMessagesCount: localUserMessages?.length ?? 0,
          agentActivityLabel,
          agentActivityTone,
          defaultWorkingLabel,
        }),
      [agentActivityLabel, agentActivityTone, defaultWorkingLabel, items, localUserMessages?.length]
    );

    // Returning to an unread Bot IM conversation (e.g. from a notification or Needs-You toast)
    // lands directly at the latest messages at the bottom in `follow` mode, superseding any
    // stale scrolled-up position without jumping back to earlier bubbles at the top.
    const entryAnchor = useMemo<EntryAnchorRequest | null>(() => {
      if (!unreadEntry?.active || unreadEntry.token <= 0) return null;
      return {
        token: unreadEntry.token,
        rowKey: null,
        synced: unreadEntry.synced,
        mode: 'follow',
      };
    }, [unreadEntry]);

    const galleryEntries = useMemo(
      () =>
        collectSessionImageGalleryEntries(
          items.flatMap((item) => (item.type === 'message' ? [item.message] : [])),
          sessionId
        ),
      [items, sessionId]
    );
    const [activeImageKey, setActiveImageKey] = useState<string | null>(null);
    const activeGalleryEntries = useMemo(() => {
      if (!activeImageKey) return EMPTY_GALLERY_ENTRIES;
      const active = galleryEntries.find((e) => e.key === activeImageKey);
      if (!active) return EMPTY_GALLERY_ENTRIES;
      return galleryEntries.filter((e) => e.galleryGroupId === active.galleryGroupId);
    }, [activeImageKey, galleryEntries]);

    useEffect(() => {
      if (
        activeImageKey &&
        findSessionImageGalleryEntryIndex(activeGalleryEntries, activeImageKey) === -1
      ) {
        setActiveImageKey(null);
      }
    }, [activeGalleryEntries, activeImageKey]);

    const imagePreviewContextValue = useMemo(
      () => ({
        openImagePreview: (imageKey: string) => setActiveImageKey(imageKey),
      }),
      []
    );
    const chatActionContextValue = useMemo(
      () => ({
        openLocalFile: onFilePathClick,
        ...(sendMessage ? { sendMessage } : {}),
        ...(onOpenHtmlFile ? { openHtmlFile: onOpenHtmlFile } : {}),
        ...(onOpenFileAttachment ? { openFileAttachment: onOpenFileAttachment } : {}),
      }),
      [onFilePathClick, onOpenFileAttachment, onOpenHtmlFile, sendMessage]
    );

    const scrollToBottom = useCallback(() => {
      listRef.current?.scrollToBottom();
    }, []);

    const scrollToMessage = useCallback(
      (messageId: string) => {
        const idx = virtualRows.findIndex(
          (row) =>
            (row.type === 'message' && row.item.message.id === messageId) ||
            (row.type === 'assistant' && row.item.message.id === messageId)
        );
        if (idx >= 0) {
          listRef.current?.scrollRowToTop(idx, {
            smooth: true,
            offset: listRef.current?.contentOffset ?? 0,
          });
        }
      },
      [virtualRows]
    );

    const scrollToBlock = useCallback(
      (blockId: string) => {
        const idx = virtualRows.findIndex(
          (row) =>
            row.type === 'assistant' &&
            row.content.kind === 'bot_bubble' &&
            getBotMessageSearchBlockId(row.item.message.id, row.content.itemIndex) === blockId
        );
        if (idx >= 0) {
          listRef.current?.scrollRowToTop(idx, {
            smooth: true,
            offset: listRef.current?.contentOffset ?? 0,
          });
        }
      },
      [virtualRows]
    );

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom,
        scrollToMessage,
        scrollToBlock,
        anchorMessage: scrollToMessage,
        isAtBottom: () => isAtBottomRef.current,
      }),
      [scrollToBlock, scrollToBottom, scrollToMessage]
    );

    const handleAtBottomChange = useCallback(
      (atBottom: boolean) => {
        isAtBottomRef.current = atBottom;
        setHasContentBelow(!atBottom);
        onAtBottomChange?.(atBottom);
      },
      [onAtBottomChange]
    );

    const handleScroll = useCallback(
      (offset: number) => {
        setIsScrolledFromTop(offset > 8);
        const handle = listRef.current;
        if (handle && onVisibleTurnRangeChange && virtualRows.length > 0) {
          const contentStart = Math.max(0, offset - handle.contentOffset);
          const firstIdx = Math.max(0, handle.findItemIndex(contentStart));
          const lastIdx = Math.min(
            virtualRows.length - 1,
            handle.findItemIndex(contentStart + handle.viewportSize)
          );
          const firstRow = virtualRows[firstIdx];
          const lastRow = virtualRows[lastIdx];
          if (firstRow && lastRow) {
            onVisibleTurnRangeChange({
              from: firstRow.messageIndex,
              to: lastRow.messageIndex + 1,
            });
          }
        }
      },
      [onVisibleTurnRangeChange, virtualRows]
    );

    const handleStateChange = useCallback((_state: ConversationScrollerState) => {}, []);

    const hasOnlyEmptyItem = items.length === 1 && items[0]?.type === 'empty';
    if ((!items.length || hasOnlyEmptyItem) && !localUserMessages?.length) {
      return (
        <SessionChatActionContext.Provider value={chatActionContextValue}>
          <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
            <ContainerQueryProvider
              ref={scrollRootRef}
              {...withClassName(stylex.props(styles.streamRoot, xstyle), className)}
            >
              <div
                {...stylex.props(styles.emptyStreamScroll)}
                data-window-session-stream-ready={initialWindowReady ? sessionId : undefined}
              >
                {emptyState ?? null}
                {activeCoordinatorStatus ? (
                  <CoordinatorWorkingRow
                    label={activeCoordinatorStatus.label}
                    tone={activeCoordinatorStatus.tone}
                    conversationFontSize={conversationFontSize}
                  />
                ) : null}
                {effectiveTrailingContent ? (
                  <ConversationColumn>{effectiveTrailingContent}</ConversationColumn>
                ) : null}
              </div>
            </ContainerQueryProvider>
          </SessionImagePreviewContext.Provider>
        </SessionChatActionContext.Provider>
      );
    }

    const rowElements: ReactElement[] = virtualRows.map((row) => {
      if (row.type === 'placeholder') {
        return <TurnPlaceholderRow key={row.key} row={row.item.row} />;
      }
      if (row.type === 'local-user') {
        return (
          <ConversationColumn
            key={row.key}
            className={stylex.props(styles.userMessagePad).className}
          >
            {row.content}
          </ConversationColumn>
        );
      }
      if (row.type === 'message') {
        const msg = row.item.message;
        const isUser = msg.role === 'user';
        return (
          <div key={row.key} {...stylex.props(styles.rowMessageWrap)}>
            <ConversationColumn
              className={
                stylex.props(
                  conversationSurface.message,
                  isUser ? styles.userMessagePad : styles.systemStripPad
                ).className
              }
            >
              {isUser ? (
                <BotUserMessageRow
                  message={msg}
                  sessionId={sessionId}
                  user={user}
                  showSenderIdentity={showSenderIdentity}
                  conversationFontSize={conversationFontSize}
                  onNavigateSession={onNavigateSession}
                />
              ) : (
                <BotSystemMessageRow
                  message={msg}
                  sessionId={sessionId}
                  onNavigateSession={onNavigateSession}
                />
              )}
            </ConversationColumn>
          </div>
        );
      }

      const { content } = row;
      const gapStyle =
        content.kind === 'bot_read_group_header'
          ? styles.readGroupGap
          : content.kind === 'bot_card'
            ? styles.cardGap
            : row.isFirstRowForMessage
              ? styles.firstRow
              : styles.siblingGap;
      const endStyle = row.endsRound
        ? styles.roundLastRow
        : row.isLastRowForMessage
          ? styles.lastRow
          : undefined;

      return (
        <ConversationColumn key={row.key} className={stylex.props(gapStyle, endStyle).className}>
          {content.kind === 'bot_bubble' ? (
            <BotReplyBubble
              messageId={row.item.message.id}
              entry={content.entry}
              itemIndex={content.itemIndex}
              isRunStart={content.isRunStart}
              isRead={content.isRead === true}
              onToggleRead={handleBubbleToggleRead}
              fallbackTimestamp={row.item.message.timestamp}
              sessionId={sessionId}
              onFilePathClick={onFilePathClick}
              conversationFontSize={conversationFontSize}
            />
          ) : content.kind === 'bot_read_group_header' ? (
            <CoordinatorReadGroupRow
              groupKey={content.groupKey}
              count={content.count}
              expanded={content.expanded}
              onToggleExpanded={() => handleReadGroupToggle(content.bubbleKeys, !content.expanded)}
            />
          ) : content.kind === 'bot_card' ? (
            <BotProactiveCardRow messageId={row.item.message.id} entry={content.entry} />
          ) : content.notice.name === 'bot_collab_request' && content.notice.meta ? (
            <div {...stylex.props(styles.avatarAlignedSlot)}>
              <BotCollabRequestCard meta={content.notice.meta as BotCollabRequestNoticeMeta} />
            </div>
          ) : content.notice.name === 'bot_trigger_receipt' && content.notice.meta ? (
            <BotTriggerReceiptRow
              meta={content.notice.meta as BotTriggerReceiptMeta}
              turnId={row.item.message.id}
              onOpenTask={coordinator?.openTask}
              onNavigateSession={onNavigateSession}
            />
          ) : (
            <SystemNoticeView
              notice={content.notice}
              entryId={row.item.message.id}
              sessionId={sessionId}
              inTurn
            />
          )}
        </ConversationColumn>
      );
    });

    const engineRowMeta: EngineRow[] = virtualRows.map(botEngineRowOf);

    if (activeCoordinatorStatus) {
      rowElements.push(
        <CoordinatorWorkingRow
          key={WORKING_ENGINE_ROW.key}
          label={activeCoordinatorStatus.label}
          tone={activeCoordinatorStatus.tone}
          conversationFontSize={conversationFontSize}
        />
      );
      engineRowMeta.push(WORKING_ENGINE_ROW);
    }

    if (effectiveTrailingContent) {
      rowElements.push(
        <ConversationColumn key={TRAILING_ENGINE_ROW.key}>
          {effectiveTrailingContent}
        </ConversationColumn>
      );
      engineRowMeta.push(TRAILING_ENGINE_ROW);
    }

    const isWorking = Boolean(
      activeCoordinatorStatus && activeCoordinatorStatus.tone !== 'warning'
    );

    return (
      <CoordinatorStreamLatestBubbleContext.Provider value={latestCoordinatorBubbleByTaskId}>
        <CoordinatorSupersededCardsContext.Provider value={supersededCoordinatorCardKeys}>
          <BotUserReactionsContext.Provider value={coordinatorUserReactions}>
            <SessionChatActionContext.Provider value={chatActionContextValue}>
              <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
                <ContainerQueryProvider
                  ref={scrollRootRef}
                  {...withClassName(stylex.props(styles.streamRoot, xstyle), className)}
                >
                  <EngineConversationScroller
                    sessionId={scrollerSessionId}
                    rows={rowElements}
                    rowMeta={engineRowMeta}
                    item={BotVirtualRowShell}
                    initialWindowReady={initialWindowReady}
                    hidden={!isVisible}
                    entryAnchor={entryAnchor}
                    suppressAutoScrollRef={suppressStickyAutoScrollRef}
                    onAtBottomChange={handleAtBottomChange}
                    onScroll={handleScroll}
                    onStateChange={handleStateChange}
                    layoutKey={String(conversationFontSize)}
                    viewportClassName={cn(
                      'chat-scrollbar',
                      stylex.props(styles.conversationViewport).className
                    )}
                    viewportStyle={CONVERSATION_VIEWPORT_STYLE}
                    bufferSize={CONVERSATION_OVERSCAN}
                    handleRef={listRef}
                  />
                  {!isMobile && isScrolledFromTop ? (
                    <div {...stylex.props(styles.topFade)} />
                  ) : null}
                  {!isMobile && hasContentBelow ? (
                    <div {...stylex.props(styles.bottomFade)} />
                  ) : null}
                  {showScrollToLatest && hasContentBelow ? (
                    <div {...stylex.props(styles.scrollToLatestWrap)}>
                      <ConversationColumn
                        className={stylex.props(styles.scrollToLatestInner).className}
                      >
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          xstyle={[
                            styles.scrollToLatestBtn,
                            resolvedTheme === 'dark' && styles.scrollToLatestDark,
                          ]}
                          onClick={scrollToBottom}
                          aria-label={t('sessions.scrollToLatest')}
                        >
                          {isWorking ? (
                            <Spinner size="small" aria-hidden="true" />
                          ) : (
                            <ArrowDown {...stylex.props(styles.scrollIcon)} aria-hidden="true" />
                          )}
                        </Button>
                      </ConversationColumn>
                    </div>
                  ) : null}
                  <ImagePreviewDialog
                    open={
                      findSessionImageGalleryEntryIndex(activeGalleryEntries, activeImageKey) !== -1
                    }
                    onOpenChange={(open) => {
                      if (!open) setActiveImageKey(null);
                    }}
                    activeImageKey={activeImageKey}
                    onActiveImageKeyChange={setActiveImageKey}
                    entries={activeGalleryEntries}
                    portalAnchorRef={scrollRootRef}
                  />
                </ContainerQueryProvider>
              </SessionImagePreviewContext.Provider>
            </SessionChatActionContext.Provider>
          </BotUserReactionsContext.Provider>
        </CoordinatorSupersededCardsContext.Provider>
      </CoordinatorStreamLatestBubbleContext.Provider>
    );
  }
);
