import type { BotChatMemberChangedMeta } from './ai';
import type { SessionHistoryInput } from './schema';
import type { BotFlockReadable, BotFlockScanRow, BotFlockWritable } from './bot-flock';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId, WorkspaceId } from './ids';
import { isValidLoroStreamsResourceId, isValidLoroStreamsSpaceId } from './loro-streams-routing';
import type { WorkspaceBot } from './workspace-bot';

/**
 * Dedicated workspace-wide lazy Flock (`{workspaceId}:bc`) for Bot group chats
 * and channels (`1 Bot + N workspace members` in v1).
 *
 * Kept separate from `{workspaceId}:bot:{botKey}` so teammates subscribing to
 * their chat list never open owner-private promises, child watches, boards, or
 * digest pointers. Also distinct from `SessionBotMarker.contextKind: 'channel'`,
 * which remains reserved for external IM connectors (e.g. Feishu).
 */
export const BOT_CHAT_VERSION = 1 as const;
export const BOT_CHAT_FLOCK_STREAM_SEGMENT = 'bc';
export const BOT_CHAT_TITLE_MAX_CHARS = 80;
export const BOT_CHAT_PREVIEW_MAX_CHARS = 240;
export const BOT_CHAT_MEMBERS_MAX = 200;
export const BOT_CHAT_THREAD_FOLD_THRESHOLD = 5;
export const BOT_CHAT_THREAD_FOLD_VISIBLE = 4;

export type BotChatLayout = 'bubbles' | 'rows';

export type BotChatDoc = {
  readonly v: 1;
  readonly chatId: string;
  readonly botId: BotId;
  readonly sessionId: SessionId;
  readonly mainChatOf?: BotId;
  readonly memberUserIds: readonly string[];
  readonly title?: string;
  readonly createdBy: string;
  readonly latestMessagePreview?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type BotChatsFlockKey = ['chat', string];

export const botChatsFlockKeys = {
  chat: (chatId: string): BotChatsFlockKey => ['chat', chatId],
} as const;

const CHAT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export const isValidBotChatId = (raw: unknown): raw is string =>
  typeof raw === 'string' && CHAT_ID_PATTERN.test(raw.trim());

export const getBotChatsFlockDocId = (workspaceId: WorkspaceId): string =>
  `${workspaceId}:${BOT_CHAT_FLOCK_STREAM_SEGMENT}`;

export const parseBotChatsFlockDocId = (flockDocId: string): WorkspaceId | null => {
  if (!isValidLoroStreamsResourceId(flockDocId)) return null;
  const sep = flockDocId.indexOf(':');
  if (sep <= 0) return null;
  const workspaceId = flockDocId.slice(0, sep);
  if (!isValidLoroStreamsSpaceId(workspaceId)) return null;
  if (flockDocId.slice(sep + 1) !== BOT_CHAT_FLOCK_STREAM_SEGMENT) return null;
  return workspaceId as WorkspaceId;
};

const normalizeUserIds = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 200 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= BOT_CHAT_MEMBERS_MAX) break;
  }
  return out;
};

export const normalizeBotChatDoc = (
  raw: unknown,
  fallbackChatId?: string
): BotChatDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_CHAT_VERSION) return undefined;
  const rawId = raw.chatId ?? fallbackChatId;
  if (typeof rawId !== 'string') return undefined;
  const chatId = rawId.trim();
  if (!CHAT_ID_PATTERN.test(chatId)) return undefined;

  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const sessionId = normalizeBoundedText(raw.sessionId, 200, { collapseWhitespace: true });
  const createdBy = normalizeBoundedText(raw.createdBy, 200, { collapseWhitespace: true });
  if (!botId || !sessionId || !createdBy) return undefined;

  const mainChatOfRaw = normalizeBoundedText(raw.mainChatOf, 200, { collapseWhitespace: true });
  const title = normalizeBoundedText(raw.title, BOT_CHAT_TITLE_MAX_CHARS, {
    collapseWhitespace: true,
  });
  const latestMessagePreview = normalizeBoundedText(
    raw.latestMessagePreview,
    BOT_CHAT_PREVIEW_MAX_CHARS,
    { collapseWhitespace: true }
  );
  const memberUserIds = normalizeUserIds(raw.memberUserIds);
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);

  return {
    v: BOT_CHAT_VERSION,
    chatId,
    botId: botId as BotId,
    sessionId: sessionId as SessionId,
    ...(mainChatOfRaw ? { mainChatOf: mainChatOfRaw as BotId } : {}),
    memberUserIds,
    ...(title ? { title } : {}),
    createdBy,
    ...(latestMessagePreview ? { latestMessagePreview } : {}),
    createdAt,
    updatedAt,
  };
};

export const createBotChatDoc = (input: {
  readonly chatId: string;
  readonly botId: BotId;
  readonly sessionId: SessionId;
  readonly mainChatOf?: BotId;
  readonly memberUserIds: readonly string[];
  readonly title?: string;
  readonly createdBy: string;
  readonly now: number;
}): BotChatDoc => {
  const members = normalizeUserIds([input.createdBy, ...input.memberUserIds]);
  const doc = normalizeBotChatDoc({
    v: BOT_CHAT_VERSION,
    chatId: input.chatId,
    botId: input.botId,
    sessionId: input.sessionId,
    ...(input.mainChatOf ? { mainChatOf: input.mainChatOf } : {}),
    memberUserIds: members,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    createdBy: input.createdBy,
    createdAt: input.now,
    updatedAt: input.now,
  });
  if (!doc) throw new Error('Invalid BotChatDoc input');
  return doc;
};

/** Membership-gated access check; always fails closed for archived Bots. */
export const canAccessBotChat = (
  chat: BotChatDoc,
  bot: Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'isArchived'> | null | undefined,
  userId: string | null | undefined
): boolean => {
  const caller = userId?.trim();
  if (!caller || !bot || bot.isArchived || bot.id !== chat.botId) return false;
  if (bot.ownerUserId === caller) return true;
  return chat.memberUserIds.includes(caller);
};

/** Spec v1: only the Bot owner or chat creator can rename a group chat/channel. */
export const canRenameBotChat = (
  chat: BotChatDoc,
  bot: Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'isArchived'> | null | undefined,
  userId: string | null | undefined
): boolean => {
  const caller = userId?.trim();
  if (!caller || chat.mainChatOf || !bot || bot.isArchived || bot.id !== chat.botId) return false;
  return bot.ownerUserId === caller || chat.createdBy === caller;
};

/**
 * Matches Devin `ChatsPage` leave/delete guard:
 * - Main chat creator cannot leave (locked in).
 * - Non-creator leaving a main chat hides it from their sidebar.
 * - Normal group chat / channel: anyone in `memberUserIds` may leave.
 */
export const canLeaveBotChat = (
  chat: BotChatDoc,
  bot: Pick<WorkspaceBot, 'id' | 'ownerUserId'> | null | undefined,
  userId: string | null | undefined
): boolean => {
  const caller = userId?.trim();
  if (!caller) return false;
  if (chat.mainChatOf) {
    return Boolean(bot && bot.ownerUserId !== caller);
  }
  return chat.memberUserIds.includes(caller);
};

/** When the caller is the last remaining member of a non-main chat, leaving deletes it. */
export const shouldDeleteBotChatOnLeave = (chat: BotChatDoc, userId: string): boolean => {
  if (chat.mainChatOf) return false;
  const caller = userId.trim();
  return chat.memberUserIds.every((id) => id === caller);
};

export const applyLeaveBotChat = (
  chat: BotChatDoc,
  userId: string,
  now: number
): { readonly deleted: boolean; readonly chat?: BotChatDoc } => {
  const caller = userId.trim();
  if (shouldDeleteBotChatOnLeave(chat, caller)) {
    return { deleted: true };
  }
  const nextMembers = chat.memberUserIds.filter((id) => id !== caller);
  return {
    deleted: false,
    chat: {
      ...chat,
      memberUserIds: nextMembers,
      updatedAt: now,
    },
  };
};

/**
 * Matches Devin `ChatsPage` `nameOf` fallback chain:
 * - Channel view (`rows`): main chat -> `"Main chat"`; title -> other member names -> preview -> `"Untitled channel"`.
 * - Normal view (`bubbles`): title -> botName + `" & N people"`.
 */
export const formatBotChatDisplayTitle = (input: {
  readonly chat: BotChatDoc;
  readonly botName: string;
  readonly currentUserId: string;
  readonly resolveMemberName: (userId: string) => string;
  readonly mode: BotChatLayout;
  readonly labels?: {
    readonly mainChat?: string;
    readonly untitled?: string;
  };
}): string => {
  const { chat, botName, currentUserId, resolveMemberName, mode, labels } = input;
  const others = chat.memberUserIds.filter((id) => id !== currentUserId);

  if (mode === 'rows') {
    if (chat.mainChatOf === chat.botId) return labels?.mainChat ?? 'Main chat';
    if (chat.title?.trim()) return chat.title.trim();
    if (others.length > 0) {
      return others.map(resolveMemberName).filter(Boolean).join(', ');
    }
    return chat.latestMessagePreview?.trim() || labels?.untitled || 'Untitled channel';
  }

  if (chat.title?.trim()) return chat.title.trim();
  if (others.length === 0) return botName;
  return `${botName} & ${others.length} ${others.length === 1 ? 'person' : 'people'}`;
};

/** Exact `(botId, otherMemberUserIds)` dedup used by Devin's Normal `To:` compose view. */
export const findMatchingBotChat = (
  chats: readonly BotChatDoc[],
  botId: BotId,
  currentUserId: string,
  otherMemberUserIds: readonly string[]
): BotChatDoc | undefined => {
  const target = new Set(
    otherMemberUserIds.map((id) => id.trim()).filter((id) => id && id !== currentUserId)
  );
  const matches = chats.filter((chat) => {
    if (chat.botId !== botId) return false;
    const chatOthers = new Set(chat.memberUserIds.filter((id) => id !== currentUserId));
    if (chatOthers.size !== target.size) return false;
    for (const id of target) {
      if (!chatOthers.has(id)) return false;
    }
    return true;
  });
  return matches.find((c) => Boolean(c.mainChatOf)) ?? matches[0];
};

/**
 * Builds a durable, quiet `role: 'system'` notice entry persisted in a group
 * chat's session history when a member joins or leaves — never wakes the Bot.
 */
export const buildBotChatMemberNoticeEntry = (input: {
  readonly id: string;
  readonly meta: BotChatMemberChangedMeta;
  readonly now: number;
}): SessionHistoryInput => ({
  id: input.id,
  role: 'system',
  timestamp: new Date(input.now).toISOString(),
  read: undefined,
  userId: undefined,
  fileDiff: [],
  items: [
    {
      type: 'system_notice',
      text: undefined,
      name: 'bot_chat_member_changed',
      meta: input.meta,
    },
  ],
});

/**
 * Devin `Os` thread folding rule:
 * - <= 5 threads: show all.
 * - > 5 threads: show first 4 plus the currently open thread (if outside first 4).
 */
export const foldChannelThreads = <T extends { readonly id: string }>(
  threads: readonly T[],
  openThreadId: string | null | undefined,
  expanded: boolean
): { readonly visible: readonly T[]; readonly hiddenCount: number } => {
  if (expanded || threads.length <= BOT_CHAT_THREAD_FOLD_THRESHOLD) {
    return { visible: threads, hiddenCount: 0 };
  }
  const visible = threads.filter(
    (thread, index) => index < BOT_CHAT_THREAD_FOLD_VISIBLE || thread.id === openThreadId
  );
  return {
    visible,
    hiddenCount: Math.max(0, threads.length - visible.length),
  };
};

// ---------------------------------------------------------------------------
// Flock read / write / delete / live-event reducers
// ---------------------------------------------------------------------------

const jsonEqual = (left: unknown, right: unknown): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right));

const readExactRow = (
  flock: BotFlockReadable,
  key: readonly string[]
): BotFlockScanRow | undefined => {
  for (const candidate of flock.scan({ prefix: key })) {
    if (
      candidate.key.length === key.length &&
      candidate.key.every((segment, index) => segment === key[index])
    ) {
      return candidate;
    }
  }
  return undefined;
};

export const readBotChatsFromFlock = (flock: BotFlockReadable): Record<string, BotChatDoc> => {
  const out: Record<string, BotChatDoc> = {};
  for (const row of flock.scan({ prefix: ['chat'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'chat' || typeof row.key[1] !== 'string') continue;
    const doc = normalizeBotChatDoc(row.value, row.key[1]);
    if (doc) out[doc.chatId] = doc;
  }
  return out;
};

export const writeBotChatToFlock = (
  flock: BotFlockWritable<BotChatsFlockKey>,
  chat: BotChatDoc
): boolean => {
  const normalized = normalizeBotChatDoc(chat, chat.chatId);
  if (!normalized) return false;
  const key = botChatsFlockKeys.chat(normalized.chatId);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotChatDoc(existing.value, normalized.chatId) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotChatFromFlock = (
  flock: BotFlockWritable<BotChatsFlockKey>,
  chatId: string
): boolean => {
  if (!isValidBotChatId(chatId)) return false;
  const key = botChatsFlockKeys.chat(chatId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotChatFlockEvents = (
  previous: Readonly<Record<string, BotChatDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotChatDoc>> => {
  let next: Record<string, BotChatDoc> | null = null;
  const mutable = (): Record<string, BotChatDoc> => {
    next ??= { ...previous };
    return next;
  };
  for (const event of events) {
    if (event.key.length !== 2 || event.key[0] !== 'chat' || typeof event.key[1] !== 'string') {
      continue;
    }
    const chatId = event.key[1].trim();
    if (!isValidBotChatId(chatId)) continue;
    const current = next ?? previous;
    const doc = event.value === undefined ? undefined : normalizeBotChatDoc(event.value, chatId);
    if (!doc) {
      if (Object.prototype.hasOwnProperty.call(current, chatId)) {
        delete mutable()[chatId];
      }
      continue;
    }
    if (!jsonEqual(current[chatId], doc)) {
      mutable()[chatId] = doc;
    }
  }
  return next ?? previous;
};
