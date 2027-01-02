import {
  hasBotBubbleBody,
  isHiddenBotSyntheticWakePrompt,
  isHumanOrLegacyMessageAuthor,
  parseBotCollabResultWakePrompt,
  parseBotTriggerWakePrompt,
  parseBotWatchdogWakePrompt,
  type BotQuestionDoc,
  type MessageContent,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';
import type { ReactNode } from 'react';
import type {
  OperationProgressGroup,
  OperationProgressGroupKind,
} from '@/components/ai-gui/created-session-list';
import { parseHistoryItemsForRender } from '@/components/ai-gui/build-chat-stream-items';
import { formatBotTaskPreviewText } from './bot-task-board-model';
import { shouldRenderSystemRowItem } from '@/components/ai-gui/message-content-guards';
import { hasVisibleOperationContent } from '@/components/ai-gui/operation-completion-visibility';
import type {
  AgentActivityTone,
  ChatStreamItem,
  PlaceholderSessionItem,
  SessionMessageItem,
} from '@/components/ai-gui/view';
import { getBotMessageSearchBlockId } from '@/lib/session-chat-search';
import { formatBotBubbleKey } from './bot-action-engine';
import { isBotReadGroupExpanded } from './bot-read-bubbles';
import { resolveAssistantCausalTurnId } from './bot-thread-model';

export const getTextContentFromMessageItems = (items: readonly MessageContent[]): string =>
  items
    .filter((entry): entry is Extract<MessageContent, { type: 'text' }> => entry.type === 'text')
    .map((entry) => entry.text)
    .join('\n');

export const isHiddenBotWakePrompt = (text: string): boolean =>
  Boolean(parseBotWatchdogWakePrompt(text)) ||
  Boolean(parseBotCollabResultWakePrompt(text)) ||
  isHiddenBotSyntheticWakePrompt(text);

/**
 * True when a `role: 'user'` turn in a Bot conversation was NOT written by a
 * human in this chat (another Session, another Bot, an external/system host, or
 * a synthetic watchdog/collab wake). These turns act as internal triggers and
 * stay hidden from the user's Bot chat stream.
 */
export const isHiddenBotUserTurn = (
  message: Pick<SessionHistoryParsed, 'role' | 'author' | 'items'>
): boolean => {
  if (message.role !== 'user') return false;
  if (!isHumanOrLegacyMessageAuthor(message.author)) return true;
  return isHiddenBotWakePrompt(getTextContentFromMessageItems(message.items));
};

// The task formatter deliberately omits fenced code. Keep a code-only message
// visible in the chat list instead of mislabeling it as an attachment.
function chatPreviewText(raw: string) {
  return formatBotTaskPreviewText(raw) || raw.trim().replace(/\s+/g, ' ').slice(0, 220);
}

/** Match the visible chat bubbles, never the raw assistant trace or a background wake. */
export function latestBotMessagePreview(
  turns: readonly Pick<
    SessionHistory | SessionHistoryParsed,
    'role' | 'author' | 'timestamp' | 'items'
  >[]
) {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.role === 'system') continue;
    const items = parseHistoryItemsForRender(turn.items);
    if (turn.role === 'user') {
      if (isHiddenBotUserTurn({ role: turn.role, author: turn.author, items })) continue;
      const raw = getTextContentFromMessageItems(items);
      if (parseBotTriggerWakePrompt(raw)) continue;
      const body = chatPreviewText(raw);
      if (body || items.some((item) => item.type === 'image' || item.type === 'file')) {
        return { body, timestamp: turn.timestamp };
      }
      continue;
    }
    for (let j = items.length - 1; j >= 0; j--) {
      const item = items[j]!;
      if (item.type !== 'bot_message' || (!hasBotBubbleBody(item) && !item.card)) continue;
      const body = chatPreviewText(item.body) || formatBotTaskPreviewText(item.card?.title);
      return { body, timestamp: item.createdAt ?? turn.timestamp };
    }
  }
  return null;
}

/** Pure `operation_progress` rows for Bot conversations (excludes completion receipts). */
export function getBotOperationProgressGroup(
  message: SessionHistoryParsed
): OperationProgressGroup | null {
  if (message.role !== 'system') return null;
  let groupKind: OperationProgressGroupKind | null = null;
  const cards: OperationProgressGroup['cards'] = [];
  for (const item of message.items) {
    if (item.type !== 'operation_progress') return null;
    const nextKind: OperationProgressGroupKind =
      item.operationKind === 'session_chat' || item.operationKind === 'session_chat_many'
        ? 'chat'
        : 'create';
    if (groupKind && groupKind !== nextKind) return null;
    groupKind = nextKind;
    cards.push(
      ...item.items.map((entry) => ({
        sessionId: entry.target.sessionId,
        fallbackTitle: entry.label,
        status: entry.status,
      }))
    );
  }
  return groupKind && cards.length ? { kind: groupKind, cards } : null;
}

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
      const isNonHumanOrSynthetic =
        isHiddenBotUserTurn(msg) || Boolean(parseBotTriggerWakePrompt(userText));
      activeUserTurnId = isNonHumanOrSynthetic ? null : msg.id;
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
    }
  | {
      kind: 'bot_question';
      entry: Extract<MessageContent, { type: 'bot_question' }>;
      settled?: Extract<MessageContent, { type: 'bot_question_settled' }>;
      itemIndex: number;
    };

type BotAssistantVirtualRow = {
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

export function foldReadCoordinatorRows(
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
  const replacedMessageIds = new Set<string>();
  for (const item of items) {
    if (item.type !== 'message' || item.message.role !== 'assistant') continue;
    for (const entry of item.message.items) {
      if (entry.type !== 'bot_message' || !Array.isArray(entry.replaces)) continue;
      for (const targetId of entry.replaces) {
        const trimmed = targetId.trim();
        if (trimmed) replacedMessageIds.add(trimmed);
      }
    }
  }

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
      if (isHiddenBotUserTurn(msg)) {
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
          if (entry.id && replacedMessageIds.has(entry.id)) {
            return;
          }
          if (hasBotBubbleBody(entry)) {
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
          if (entry.card && !entry.inboxCardId) {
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
        } else if (entry.type === 'bot_question') {
          const settled = msg.items.find(
            (candidate): candidate is Extract<MessageContent, { type: 'bot_question_settled' }> =>
              candidate.type === 'bot_question_settled' && candidate.questionId === entry.id
          );
          if (!settled) return;
          coordinatorEntries.push({
            key: `${msg.id}:question:${entry.id}:${itemIndex}`,
            content: {
              kind: 'bot_question',
              entry,
              settled,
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

/**
 * Finds the latest unsettled `bot_question` item in a Bot chat stream so
 * `BotChatSurface` can dock it inside the composer tray (`BotQuestionEyebrow`)
 * rather than leaving it inline inside the message transcript.
 */
export function findLatestOpenBotQuestion(
  items: readonly ChatStreamItem[],
  sessionId: SessionId
): BotQuestionDoc | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.type !== 'message' || item.message.role !== 'assistant') continue;
    const msg = item.message;
    for (let j = msg.items.length - 1; j >= 0; j -= 1) {
      const entry = msg.items[j];
      if (!entry || entry.type !== 'bot_question') continue;
      const settled = msg.items.some(
        (candidate) =>
          candidate.type === 'bot_question_settled' && candidate.questionId === entry.id
      );
      if (settled) continue;
      const createdAt = entry.createdAt ?? (Date.parse(msg.timestamp) || 0);
      return {
        v: 1,
        id: entry.id,
        sessionId,
        status: 'open',
        questions: entry.questions,
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        createdAt,
        updatedAt: createdAt,
      };
    }
  }
  return null;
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
  botTurnState,
  defaultBlockedLabel,
  sleepingLabel,
}: {
  items: readonly ChatStreamItem[];
  localUserMessagesCount?: number;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  defaultWorkingLabel: string;
  botTurnState?: {
    readonly turnState?: 'working' | 'blocked' | 'sleeping';
    readonly userActionRequired?: string;
  } | null;
  defaultBlockedLabel?: string;
  sleepingLabel?: string;
}): ActiveBotStatus | null {
  if (agentActivityTone === 'warning' && agentActivityLabel) {
    return { label: agentActivityLabel, tone: 'warning' };
  }
  if (!agentActivityLabel) {
    if (botTurnState?.turnState === 'blocked') {
      return {
        label: botTurnState.userActionRequired || defaultBlockedLabel || 'Waiting for response',
        tone: 'warning',
      };
    }
    if (botTurnState?.turnState === 'sleeping') {
      return {
        label: sleepingLabel || 'Sleeping',
        tone: 'primary',
      };
    }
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
      (entry.card || hasBotBubbleBody(entry))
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
