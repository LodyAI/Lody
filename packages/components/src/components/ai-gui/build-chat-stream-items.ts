import { assistantItemIndex } from '../../lib/assistant-item-index';
import type { MessageContent, SessionHistory, SessionHistoryParsed, SessionId } from '@lody/shared';
import {
  loadedStart,
  isEmptyAssistantIndexRow,
  resolveLastAssistantTurnIds,
  isUnloadedTurnId,
  type ConversationView,
  type TurnIndexRow,
} from '@/lib/conversation-view';
import type { ChatStreamItem, PlaceholderSessionItem } from './view';
import {
  normalizeMessageContent,
  readLocalWorktreeBaseWarningMeta,
} from './message-content-guards';

export type BuildChatStreamItemsCache = ReadonlyMap<string, CachedChatStreamMessageItem>;

export type BuildChatStreamItemsResult = {
  items: ChatStreamItem[];
  lastAssistantMessageId: string | null;
  lastCompletedAssistantMessageId: string | null;
  cache: BuildChatStreamItemsCache;
};

type CachedChatStreamMessageItem = {
  readonly item: ChatStreamItem & { type: 'message' };
  readonly rawEntry: SessionHistory;
  readonly rawAcpTurnId: unknown;
  readonly rawItems: unknown;
  readonly rawStatus: unknown;
  readonly rawModelInfo: unknown;
  readonly rawFileDiff: unknown;
  readonly rawPlan: unknown;
  /** Preceding user-turn config attached for assistant header display. */
  readonly rawTurnInputConfig: unknown;
};

const EMPTY_CHAT_STREAM_ITEM: ChatStreamItem = { type: 'empty' };

/** Local-worktree base notices describe where the conversation starts, not a turn. */
const isLocalWorktreeBaseMessage = (message: SessionHistoryParsed): boolean =>
  assistantItemIndex(message.items)?.hasNotices !== false &&
  message.items.some(
    (item) =>
      item.type === 'system_notice' &&
      item.name === 'agent_warning' &&
      readLocalWorktreeBaseWarningMeta(item.meta) !== null
  );

export const parseHistoryItemsForRender = (rawItems: unknown): MessageContent[] => {
  if (!Array.isArray(rawItems)) return [];
  if (assistantItemIndex(rawItems)?.normalized) return rawItems;
  return rawItems
    .map((item) => normalizeMessageContent(item))
    .filter((item): item is MessageContent => item !== null);
};

/**
 * An assistant entry with no items and no plan renders to `null` (see `ChatItem`
 * in view.tsx). Interrupted / aborted turns leave exactly these behind.
 */
const isEmptyAssistantMessage = (message: SessionHistoryParsed): boolean =>
  message.role === 'assistant' &&
  !message.items.length &&
  !(message.plan && message.plan.length > 0);

function canReuseCachedMessageItem(
  cached: CachedChatStreamMessageItem | undefined,
  entry: SessionHistory,
  sessionId: SessionId,
  turnIndex: number,
  /** Resolved config we would attach to this message (user's own or inherited). */
  expectedInputConfig: SessionHistoryParsed['inputConfig']
): cached is CachedChatStreamMessageItem {
  return (
    cached !== undefined &&
    cached.item.sessionId === sessionId &&
    cached.item.turnIndex === turnIndex &&
    cached.rawEntry === entry &&
    cached.rawAcpTurnId === entry.acpTurnId &&
    cached.rawItems === entry.items &&
    cached.item.message.id === entry.id &&
    cached.item.message.role === entry.role &&
    cached.rawStatus === entry.status &&
    cached.item.message.read === (entry.read ?? false) &&
    cached.item.message.timestamp === entry.timestamp &&
    cached.item.message.endedAt === entry.endedAt &&
    cached.item.message.permissionWaitMs === entry.permissionWaitMs &&
    cached.item.message.userId === entry.userId &&
    cached.item.message.userTurnId === entry.userTurnId &&
    cached.item.message.queueRevisionId === entry.queueRevisionId &&
    cached.item.message.author === entry.author &&
    cached.rawModelInfo === entry.modelInfo &&
    cached.item.message.tokenUsage === entry.tokenUsage &&
    cached.rawFileDiff === entry.fileDiff &&
    cached.item.message.finished === entry.finished &&
    cached.item.message.threadRoots === entry.threadRoots &&
    cached.rawPlan === entry.plan &&
    cached.rawTurnInputConfig === expectedInputConfig
  );
}

function createCachedMessageItem(
  entry: SessionHistory,
  sessionId: SessionId,
  turnIndex: number,
  message: SessionHistoryParsed
): CachedChatStreamMessageItem {
  return {
    item: { type: 'message', sessionId, message, turnIndex },
    rawEntry: entry,
    rawAcpTurnId: entry.acpTurnId,
    rawItems: entry.items,
    rawStatus: entry.status,
    rawModelInfo: entry.modelInfo,
    rawFileDiff: entry.fileDiff,
    rawPlan: entry.plan,
    rawTurnInputConfig: message.inputConfig,
  };
}

// Placeholder items are keyed by the index row object: the view hands out a
// new row whenever the turn's index facts change, so identity is the change
// signal and unchanged placeholders keep their item (and Virtua row) identity.
const placeholderItemCache = new WeakMap<TurnIndexRow, PlaceholderSessionItem>();

const placeholderItemFor = (row: TurnIndexRow, turnIndex: number): PlaceholderSessionItem => {
  const cached = placeholderItemCache.get(row);
  if (cached && cached.turnIndex === turnIndex) return cached;
  const item: PlaceholderSessionItem = { type: 'placeholder', row, turnIndex };
  placeholderItemCache.set(row, item);
  return item;
};

/**
 * Build the Virtua VList item list from a `ConversationView`: one item per turn
 * in conversation order — a parsed message for hydrated turns, a placeholder
 * carrying the index row for the rest. Both carry `turnIndex`, the absolute
 * position every scroll target and outline anchor is expressed in.
 *
 * Two defensive normalizations keep the virtual list robust against histories
 * left in an unusual shape by interrupted / bad-network turns. Such shapes
 * corrupt Virtua's index-keyed size cache and make its absolutely-positioned
 * rows overlap ("explode") deterministically — a stable, per-conversation bug:
 *
 *  1. Drop empty assistant entries (no items, no plan). They render to `null`,
 *     i.e. a virtual row with no DOM for Virtua's ResizeObserver to measure, so
 *     Virtua keeps a stale/estimated size and every offset after it drifts.
 *     The same rule applies to placeholders through the index row's counts.
 *  2. De-duplicate by `id`. The VList keys rows by `history.id`; a duplicate id
 *     produces duplicate React keys and desyncs Virtua's element↔index map. Ids
 *     are random UUIDs so collisions are improbable, but this is cheap insurance
 *     so a single corrupt doc cannot permanently break the layout.
 *
 * `lastAssistantMessageId` / `lastCompletedAssistantMessageId` come from the
 * index over the WHOLE conversation with the same empty-entry rule, so
 * context-window usage / quick actions attach to the last rendered assistant
 * message whether or not it is hydrated.
 */
/** Notices the emitting agent turn owns; anything else keeps its own row. */
const MERGEABLE_NOTICE_NAMES = new Set(['agent_warning', 'chat_failed']);

/**
 * Index of the assistant row this notice belongs to, or `null` to leave it in
 * place. Requires the assistant to be the row immediately before it AND to be
 * hydrated: in a windowed view the neighbour may be a placeholder, and a notice
 * must never attach to a row whose content has not been read.
 */
function mergeableNoticeTargetIndex(
  items: ChatStreamItem[],
  message: SessionHistoryParsed
): number | null {
  if (message.role !== 'system') return null;
  if (!message.items.length) return null;
  const allMergeable = message.items.every(
    (item) =>
      item.type === 'system_notice' && 'name' in item && MERGEABLE_NOTICE_NAMES.has(item.name)
  );
  if (!allMergeable) return null;

  const previousIndex = items.length - 1;
  const previous = items[previousIndex];
  if (!previous || previous.type !== 'message') return null;
  if (previous.message.role !== 'assistant') return null;
  return previousIndex;
}

/** Cache residency does not grant render ownership; static readers may render every body. */
export function buildChatStreamItems(
  view: ConversationView | null,
  sessionId: SessionId,
  previousCache?: BuildChatStreamItemsCache,
  shouldRenderTurn: (index: number) => boolean = () => true
): BuildChatStreamItemsResult {
  const items: ChatStreamItem[] = [];
  const seenIds = new Set<string>();
  const cache = new Map<string, CachedChatStreamMessageItem>();
  if (!view) {
    return {
      items: [EMPTY_CHAT_STREAM_ITEM],
      lastAssistantMessageId: null,
      lastCompletedAssistantMessageId: null,
      cache,
    };
  }
  const { lastAssistantMessageId, lastCompletedAssistantMessageId } =
    resolveLastAssistantTurnIds(view);
  /** Config from the latest user turn — attached to the following assistant
   *  so the model meta row can show the full turn run-config on demand. A
   *  non-hydrated user turn resets it: the header then shows nothing rather
   *  than an older turn's configuration. */
  let lastUserInputConfig: SessionHistoryParsed['inputConfig'] | undefined;
  /** Worktree base notices open the conversation instead of ending it. */
  const originItems: ChatStreamItem[] = [];

  for (let turnIndex = loadedStart(view); turnIndex < view.turnCount; turnIndex += 1) {
    const row = view.index(turnIndex);
    if (!row) continue;
    // Reverse-page views keep absolute positions with sentinel rows until the
    // user requests the older page. A sentinel is layout space, never a chat
    // message or a placeholder that should reach the renderer.
    if (isUnloadedTurnId(row.id)) continue;
    const entry = view.turn(turnIndex);

    // A leased predecessor supplies configuration even when its body is offscreen.
    if (row.role === 'user') lastUserInputConfig = entry?.inputConfig;

    if (!entry || !shouldRenderTurn(turnIndex)) {
      if (isEmptyAssistantIndexRow(row)) continue;
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      items.push(placeholderItemFor(row, turnIndex));
      continue;
    }

    const expectedInputConfig =
      entry.role === 'user'
        ? entry.inputConfig
        : entry.role === 'assistant'
          ? (entry.inputConfig ?? lastUserInputConfig)
          : entry.inputConfig;

    const cached = previousCache?.get(entry.id);
    if (canReuseCachedMessageItem(cached, entry, sessionId, turnIndex, expectedInputConfig)) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      cache.set(entry.id, cached);
      (isLocalWorktreeBaseMessage(cached.item.message) ? originItems : items).push(cached.item);
      continue;
    }

    const message: SessionHistoryParsed = {
      id: entry.id,
      items: parseHistoryItemsForRender(entry.items),
      role: entry.role,
      status: entry.status,
      read: entry.read ?? false,
      timestamp: entry.timestamp,
      endedAt: entry.endedAt,
      permissionWaitMs: entry.permissionWaitMs,
      userId: entry.userId,
      userTurnId: entry.userTurnId,
      queueRevisionId: entry.queueRevisionId,
      author: entry.author,
      acpTurnId: entry.acpTurnId,
      modelInfo: entry.modelInfo,
      tokenUsage: entry.tokenUsage,
      fileDiff: entry.fileDiff,
      finished: entry.finished,
      plan: entry.plan,
      threadRoots: entry.threadRoots,
      // User turns keep their own config; assistant turns inherit the
      // preceding user's so the header can list mode / effort / plan / fast.
      inputConfig: expectedInputConfig,
    };

    if (isEmptyAssistantMessage(message)) continue;
    if (seenIds.has(message.id)) continue;

    if (isLocalWorktreeBaseMessage(message)) {
      seenIds.add(message.id);
      const cachedMessageItem = createCachedMessageItem(entry, sessionId, turnIndex, message);
      cache.set(message.id, cachedMessageItem);
      originItems.push(cachedMessageItem.item);
      continue;
    }

    // An agent warning / failure is durably its OWN system turn — the CLI keeps
    // it out of the assistant entry so it never reaches titles or replay
    // prompts. That is right for storage and wrong for reading: on its own row
    // it lands after the turn's footer, so the timestamp and copy button sit
    // between the agent's answer and the agent's own warning about it.
    //
    // So fold it back at RENDER time only. `buildConversationMarkdown` reads the
    // ConversationView, not these items, so copy/share/replay stay unpolluted.
    // With no assistant turn to attach to (a notice that opens a session, or one
    // following a user turn) it stays exactly where it is.
    const mergeTarget = mergeableNoticeTargetIndex(items, message);
    if (mergeTarget !== null) {
      const target = items[mergeTarget] as ChatStreamItem & { type: 'message' };
      seenIds.add(message.id);
      items[mergeTarget] = {
        ...target,
        message: { ...target.message, items: [...target.message.items, ...message.items] },
      };
      // The host entry is unchanged, so a cached copy of it would be reused
      // WITHOUT this notice on the next build. Drop it and rebuild instead.
      cache.delete(target.message.id);
      continue;
    }

    seenIds.add(message.id);

    const cachedMessageItem = createCachedMessageItem(entry, sessionId, turnIndex, message);
    cache.set(message.id, cachedMessageItem);
    items.push(cachedMessageItem.item);
  }

  const orderedItems = originItems.length ? [...originItems, ...items] : items;
  if (!orderedItems.length) {
    return {
      items: [EMPTY_CHAT_STREAM_ITEM],
      lastAssistantMessageId: null,
      lastCompletedAssistantMessageId: null,
      cache,
    };
  }
  return { items: orderedItems, lastAssistantMessageId, lastCompletedAssistantMessageId, cache };
}
