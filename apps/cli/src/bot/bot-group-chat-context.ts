import {
  isBotSession,
  type BotChatDoc,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { readBotChatsFromRepo, readVerifiedWorkspaceBotByIdStrict } from './bot-catalog';

export interface GroupChatContextInput {
  readonly chat: BotChatDoc;
  readonly ownerUserId?: string;
  readonly requesterUserId?: string;
  readonly previousMemberUserIds?: readonly string[];
  readonly resolveMemberName?: (userId: string) => string;
}

/**
 * Formats a compact, factual `<group_chat_members>` turn header so the Bot
 * immediately sees who is in the room, who joined/left since the previous turn,
 * and who sent the current message — without spending an extra turn when members change.
 */
export function formatGroupChatContextHeader(input: GroupChatContextInput): string {
  const { chat, ownerUserId, requesterUserId, previousMemberUserIds } = input;
  const label = (userId: string) => {
    const name = input.resolveMemberName?.(userId)?.trim();
    return name && name !== userId ? `${name} (${userId})` : userId;
  };
  const currentSet = new Set(chat.memberUserIds);
  const prevSet = previousMemberUserIds ? new Set(previousMemberUserIds) : null;
  const joined = prevSet ? chat.memberUserIds.filter((id) => !prevSet.has(id)) : [];
  const left = prevSet ? previousMemberUserIds!.filter((id) => !currentSet.has(id)) : [];

  const lines = ['<group_chat_members>'];
  if (chat.title?.trim()) lines.push(`channel: ${chat.title.trim()}`);
  lines.push(`chat_id: ${chat.chatId}`);
  if (ownerUserId) lines.push(`bot_owner: ${label(ownerUserId)}`);
  lines.push(`members: ${chat.memberUserIds.map(label).join(', ') || '(none)'}`);
  if (joined.length > 0) lines.push(`joined_since_last_turn: ${joined.map(label).join(', ')}`);
  if (left.length > 0) lines.push(`left_since_last_turn: ${left.map(label).join(', ')}`);
  if (requesterUserId?.trim()) lines.push(`sender: ${label(requesterUserId.trim())}`);
  lines.push('</group_chat_members>');
  return lines.join('\n');
}

export async function resolveGroupChatContextHeader(args: {
  readonly repo: Parameters<typeof readBotChatsFromRepo>[0];
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly ownMeta: SessionMeta | undefined;
  readonly requesterUserId?: string;
  readonly previousMembersBySession: Map<SessionId, readonly string[]>;
  readonly resolveUserDisplayName?: (userId: string) => Promise<string | undefined>;
}): Promise<string | undefined> {
  if (!isBotSession(args.ownMeta)) return undefined;
  const chats = await readBotChatsFromRepo(args.repo, args.workspaceId).catch(() => ({}));
  const chat = Object.values(chats).find((c) => c.sessionId === args.sessionId && !c.mainChatOf);
  if (!chat) return undefined;

  const botRead = await readVerifiedWorkspaceBotByIdStrict(
    args.repo,
    args.workspaceId,
    chat.botId
  ).catch(() => undefined);
  const ownerUserId = botRead?.status === 'ok' ? botRead.bot.ownerUserId : undefined;

  const userIds = new Set<string>([
    ...chat.memberUserIds,
    ...(ownerUserId ? [ownerUserId] : []),
    ...(args.requesterUserId?.trim() ? [args.requesterUserId.trim()] : []),
    ...(args.previousMembersBySession.get(args.sessionId) ?? []),
  ]);
  const names = new Map<string, string>();
  if (args.resolveUserDisplayName) {
    await Promise.all(
      Array.from(userIds).map(async (uid) => {
        const resolved = await args.resolveUserDisplayName!(uid).catch(() => undefined);
        if (resolved?.trim()) names.set(uid, resolved.trim());
      })
    );
  }

  const previousMemberUserIds = args.previousMembersBySession.get(args.sessionId);
  args.previousMembersBySession.set(args.sessionId, [...chat.memberUserIds]);

  return formatGroupChatContextHeader({
    chat,
    ownerUserId,
    requesterUserId: args.requesterUserId,
    previousMemberUserIds,
    resolveMemberName: (uid) => names.get(uid) ?? uid,
  });
}
