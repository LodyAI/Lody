import {
  canLeaveBotChat,
  canRenameBotChat,
  findMatchingBotChat,
  shouldDeleteBotChatOnLeave,
  type BotChatDoc,
  type BotChatLayout,
  type BotId,
  type BotInboxCardDoc,
  type WorkspaceBot,
} from '@lody/shared';

/** Exact circular cutout coordinates copied from Devin `ChatsPage` (`Bo`, `Vo`). */
export const BOT_CHAT_AVATAR_MASKS: readonly (readonly (readonly [number, number, number])[])[] = [
  [
    [3, 3, 20],
    [17, 17, 16],
  ],
  [
    [3, 3, 20],
    [19, 14, 14],
    [10, 23, 11],
  ],
];

export const BOT_CHAT_AVATAR_MASK_GAP = 1.5;

/** Exact CSS radial-gradient intersection mask copied from Devin `ChatsPage` (`Uo`). */
export function buildBotChatAvatarMaskStyle(
  current: readonly [number, number, number],
  following: readonly (readonly [number, number, number])[],
  scale: number
): { readonly maskImage?: string; readonly maskComposite?: 'intersect' } {
  if (following.length === 0) return {};
  const [ox, oy] = current;
  const maskImage = following
    .map(
      ([x, y, d]) =>
        `radial-gradient(circle ${d / 2 + BOT_CHAT_AVATAR_MASK_GAP * scale}px at ${x + d / 2 - ox}px ${y + d / 2 - oy}px, transparent calc(100% - ${0.5 * scale}px), #000 100%)`
    )
    .join(', ');
  return { maskImage, maskComposite: 'intersect' };
}

export type BotChatDotState = 'attention' | 'unread' | undefined;

/** Attention dot (`unseenAskChatIds`) always outranks ordinary unread dot. */
export function resolveBotChatDotState(attention: boolean, unread: boolean): BotChatDotState {
  if (attention) return 'attention';
  if (unread) return 'unread';
  return undefined;
}

export function aggregateBotChatDotState(
  chats: readonly BotChatDoc[],
  unreadChatIds: ReadonlySet<string>,
  attentionChatIds: ReadonlySet<string>
): BotChatDotState {
  let hasUnread = false;
  for (const chat of chats) {
    if (attentionChatIds.has(chat.chatId)) return 'attention';
    if (unreadChatIds.has(chat.chatId)) hasUnread = true;
  }
  return hasUnread ? 'unread' : undefined;
}

/** Devin `Ks`: Normal (`bubbles`) view hides solo non-main chats. */
export function filterNormalViewBotChats(
  chats: readonly BotChatDoc[],
  currentUserId: string
): BotChatDoc[] {
  return chats.filter(
    (chat) => Boolean(chat.mainChatOf) || chat.memberUserIds.some((id) => id !== currentUserId)
  );
}

/** App path for a Bot chat link; main chats omit `chatId`, created chats include it. */
export function buildBotChatSharePath(
  workspaceSlug: string,
  chat: Pick<BotChatDoc, 'chatId' | 'botId' | 'mainChatOf'>
): string {
  const slug = workspaceSlug.trim().replace(/^\/+|\/+$/gu, '');
  if (!slug) return '';
  const suffix = chat.mainChatOf ? '' : `?chatId=${encodeURIComponent(chat.chatId)}`;
  return `/${encodeURIComponent(slug)}/bots/${encodeURIComponent(chat.botId)}${suffix}`;
}

/**
 * Normal-view composer dedup: an exact `(botId, otherMemberUserIds)` match opens
 * the existing chat instead of creating a duplicate staged session. Channel view
 * allows multiple named channels with the same membership.
 */
export function findExistingBotChatForCreate(input: {
  readonly chats: readonly BotChatDoc[];
  readonly botId: BotId;
  readonly memberUserIds: readonly string[];
  readonly currentUserId: string;
  readonly layout: BotChatLayout;
}): BotChatDoc | undefined {
  if (input.layout !== 'bubbles') return undefined;
  return findMatchingBotChat(input.chats, input.botId, input.currentUserId, input.memberUserIds);
}

/** Devin `bubbles` grouping: `Pinned` -> `Your Bots` -> `Team's Bots`. */
export function groupNormalViewBotChats(
  chats: readonly BotChatDoc[],
  botsById: ReadonlyMap<BotId, WorkspaceBot>,
  pinnedChatIds: ReadonlySet<string>,
  currentUserId: string
): {
  readonly pinned: BotChatDoc[];
  readonly personal: BotChatDoc[];
  readonly team: BotChatDoc[];
} {
  const visible = filterNormalViewBotChats(chats, currentUserId);
  const pinned: BotChatDoc[] = [];
  const personal: BotChatDoc[] = [];
  const team: BotChatDoc[] = [];
  for (const chat of visible) {
    if (pinnedChatIds.has(chat.chatId)) {
      pinned.push(chat);
      continue;
    }
    const bot = botsById.get(chat.botId);
    if (!bot || bot.ownerUserId === currentUserId) {
      personal.push(chat);
    } else {
      team.push(chat);
    }
  }
  const byUpdated = (a: BotChatDoc, b: BotChatDoc) => b.updatedAt - a.updatedAt;
  pinned.sort(byUpdated);
  personal.sort(byUpdated);
  team.sort(byUpdated);
  return { pinned, personal, team };
}

/** Devin `qs`: Channel (`rows`) view groups chats by botId with `mainChatOf` unshifted first. */
export function groupChannelViewChatsByBot(chats: readonly BotChatDoc[]): Map<BotId, BotChatDoc[]> {
  const byBot = new Map<BotId, BotChatDoc[]>();
  const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const chat of sorted) {
    const list = byBot.get(chat.botId) ?? [];
    if (chat.mainChatOf === chat.botId) {
      list.unshift(chat);
    } else {
      list.push(chat);
    }
    byBot.set(chat.botId, list);
  }
  return byBot;
}

/** Devin `Js`: pick main chat > first pinned chat > first chat as a Bot's representative row. */
export function pickRepresentativeBotChat(
  botChats: readonly BotChatDoc[],
  pinnedChatIds: ReadonlySet<string>
): BotChatDoc | undefined {
  if (botChats.length === 0) return undefined;
  return (
    botChats.find((c) => Boolean(c.mainChatOf)) ??
    botChats.find((c) => pinnedChatIds.has(c.chatId)) ??
    botChats[0]
  );
}

/**
 * Devin `Zs` + `$s` grouping for Channel view's top Bot list:
 * splits representative Bot chats into `pinned` tiles, `personal` ("Your Bots"),
 * and `team` ("Team's Bots") while preserving Bot recency ordering.
 */
export function groupChannelViewRepresentativeChats(
  chatsByBot: ReadonlyMap<BotId, readonly BotChatDoc[]>,
  botsById: ReadonlyMap<BotId, WorkspaceBot>,
  pinnedChatIds: ReadonlySet<string>,
  currentUserId: string
): {
  readonly pinned: BotChatDoc[];
  readonly personal: BotChatDoc[];
  readonly team: BotChatDoc[];
} {
  const pinned: BotChatDoc[] = [];
  const personal: BotChatDoc[] = [];
  const team: BotChatDoc[] = [];
  for (const [botId, botChats] of chatsByBot.entries()) {
    const rep = pickRepresentativeBotChat(botChats, pinnedChatIds);
    if (!rep) continue;
    const isPinned =
      pinnedChatIds.has(rep.chatId) || botChats.some((c) => pinnedChatIds.has(c.chatId));
    if (isPinned) {
      pinned.push(rep);
      continue;
    }
    const bot = botsById.get(botId);
    if (!bot || bot.ownerUserId === currentUserId) {
      personal.push(rep);
    } else {
      team.push(rep);
    }
  }
  return { pinned, personal, team };
}

/** Computes unread chat IDs from per-chat `lastReadAt` timestamps. */
export function computeUnreadBotChatIds(
  chats: readonly BotChatDoc[],
  readAtByChatId: Readonly<Record<string, number>>
): Set<string> {
  const unread = new Set<string>();
  for (const chat of chats) {
    if (!chat.latestMessagePreview && chat.updatedAt <= chat.createdAt) continue;
    const readAt = readAtByChatId[chat.chatId] ?? 0;
    if (chat.updatedAt > readAt) {
      unread.add(chat.chatId);
    }
  }
  return unread;
}

/** Maps active Needs-You inbox cards to the Bot chat IDs that should show an attention dot. */
export function computeAttentionBotChatIds(
  chats: readonly BotChatDoc[],
  inboxCards: Readonly<Record<string, BotInboxCardDoc>>
): Set<string> {
  const activeSessionIds = new Set<string>();
  const activeBotIds = new Set<string>();
  for (const card of Object.values(inboxCards)) {
    if (card.status !== 'active') continue;
    activeSessionIds.add(card.sourceSessionId);
    activeBotIds.add(card.botId);
  }
  const attention = new Set<string>();
  for (const chat of chats) {
    if (activeSessionIds.has(chat.sessionId)) {
      attention.add(chat.chatId);
    } else if (chat.mainChatOf && activeBotIds.has(chat.botId)) {
      attention.add(chat.chatId);
    }
  }
  return attention;
}

export type BotChatContextMenuActionId =
  | 'pin'
  | 'rename'
  | 'mark_read'
  | 'copy_link'
  | 'chat_settings'
  | 'bot_settings'
  | 'leave_or_delete';

/** Exact item ordering and visibility guards matching Devin `ChatsPage` (`Po`). */
export function computeBotChatMenuItems(input: {
  readonly chat: BotChatDoc;
  readonly bot: Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'isArchived'> | null | undefined;
  readonly currentUserId: string;
  readonly pinned: boolean;
  readonly isUnread: boolean;
  readonly canPin: boolean;
  readonly allowLeave: boolean;
  readonly isChannelView: boolean;
}): readonly BotChatContextMenuActionId[] {
  const items: BotChatContextMenuActionId[] = [];
  if (input.canPin) items.push('pin');
  if (canRenameBotChat(input.chat, input.bot, input.currentUserId)) items.push('rename');
  if (input.isChannelView && input.isUnread) items.push('mark_read');
  items.push('copy_link');
  items.push('chat_settings');
  if (input.bot) items.push('bot_settings');
  if (input.allowLeave && canLeaveBotChat(input.chat, input.bot, input.currentUserId)) {
    items.push('leave_or_delete');
  }
  return items;
}

/** Exact leave vs delete semantics and copy matching Devin `ChatsPage` (`ms`). */
export function resolveBotChatLeaveCopy(
  chat: BotChatDoc,
  currentUserId: string,
  displayName: string,
  isChannelView: boolean
): {
  readonly mode: 'leave_main' | 'leave' | 'delete';
  readonly deleteChat: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
} {
  if (chat.mainChatOf) {
    return {
      mode: 'leave_main',
      deleteChat: false,
      title: `Leave ${displayName}?`,
      description:
        'You will stop seeing this chat, and this Bot leaves your sidebar. Add it back to your sidebar to rejoin.',
      confirmLabel: 'Leave',
    };
  }
  const noun = isChannelView ? 'channel' : 'chat';
  if (shouldDeleteBotChatOnLeave(chat, currentUserId)) {
    return {
      mode: 'delete',
      deleteChat: true,
      title: `Delete ${displayName}?`,
      description: `You are the only person in this ${noun}, so leaving deletes it for good.`,
      confirmLabel: 'Delete',
    };
  }
  return {
    mode: 'leave',
    deleteChat: false,
    title: `Leave ${displayName}?`,
    description: `You will stop seeing this ${noun}. Someone still in it can add you back.`,
    confirmLabel: 'Leave',
  };
}
