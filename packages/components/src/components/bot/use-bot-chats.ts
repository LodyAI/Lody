import {
  applyLeaveBotChat,
  buildBotChatMemberNoticeEntry,
  canAccessBotChat,
  createBotChatDoc,
  getServerNow,
  type BotChatDoc,
  type BotChatLayout,
  type BotId,
  type SessionId,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { acquireBotChatsRoom, peekBotChatsRoom } from '@/lib/bot-flock-rooms';
import { deleteWorkspaceBotChat, writeWorkspaceBotChat } from '@/lib/workspace-catalog-write';

const readPref = <T>(key: string, fallback: T): T => {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

const writePref = (key: string, value: unknown): void => {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota/privacy failures.
  }
};

/**
 * Live subscription and mutations for the workspace Bot group-chats Flock (`{workspaceId}:bc`).
 * All reads fail closed through `canAccessBotChat`; user preferences stay local per account.
 */
export function useBotChats(input: {
  readonly currentUserId: string | null | undefined;
  readonly botsById: ReadonlyMap<BotId, WorkspaceBot>;
  readonly enabled?: boolean;
}) {
  const { currentUserId, botsById, enabled = true } = input;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceKey = runtime?.workspaceId ?? 'local';
  const userKey = currentUserId?.trim() || 'anon';

  const layoutKey = `lody:bot-chats:layout:${userKey}:${workspaceKey}`;
  const introKey = `lody:bot-chats:channel-intro-seen:${userKey}`;
  const pinsKey = `lody:bot-chats:pins:${userKey}:${workspaceKey}`;

  const [chatsMap, setChatsMap] = useState<Readonly<Record<string, BotChatDoc>>>(() =>
    enabled ? (peekBotChatsRoom(runtime) ?? {}) : {}
  );
  const [layout, setLayoutState] = useState<BotChatLayout>(() =>
    readPref<BotChatLayout>(layoutKey, 'bubbles')
  );
  const [channelIntroSeen, setChannelIntroSeenState] = useState<boolean>(() =>
    readPref<boolean>(introKey, false)
  );
  const [pinnedIds, setPinnedIdsState] = useState<string[]>(() => readPref<string[]>(pinsKey, []));

  useEffect(() => {
    if (!enabled || !runtime) {
      setChatsMap({});
      return;
    }
    const peek = peekBotChatsRoom(runtime);
    if (peek) setChatsMap(peek);
    const sub = acquireBotChatsRoom(runtime, setChatsMap);
    return () => {
      sub.release();
    };
  }, [enabled, runtime]);

  const accessibleChats = useMemo(() => {
    if (!currentUserId) return [];
    return Object.values(chatsMap).filter((chat) =>
      canAccessBotChat(chat, botsById.get(chat.botId), currentUserId)
    );
  }, [botsById, chatsMap, currentUserId]);

  const pinnedChatIds = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const setLayout = useCallback(
    (next: BotChatLayout) => {
      setLayoutState(next);
      writePref(layoutKey, next);
    },
    [layoutKey]
  );

  const markChannelIntroSeen = useCallback(() => {
    setChannelIntroSeenState(true);
    writePref(introKey, true);
  }, [introKey]);

  const togglePin = useCallback(
    (chatId: string, pinned: boolean) => {
      setPinnedIdsState((prev) => {
        const next = pinned
          ? prev.includes(chatId)
            ? prev
            : [chatId, ...prev]
          : prev.filter((id) => id !== chatId);
        writePref(pinsKey, next);
        return next;
      });
    },
    [pinsKey]
  );

  const createChat = useCallback(
    async (args: {
      readonly chatId: string;
      readonly botId: BotId;
      readonly sessionId: SessionId;
      readonly mainChatOf?: BotId;
      readonly title?: string;
      readonly memberUserIds: readonly string[];
    }) => {
      if (!runtime || !currentUserId) throw new Error('Workspace runtime unavailable');
      const doc = createBotChatDoc({
        chatId: args.chatId,
        botId: args.botId,
        sessionId: args.sessionId,
        ...(args.mainChatOf ? { mainChatOf: args.mainChatOf } : {}),
        title: args.title,
        memberUserIds: args.memberUserIds,
        createdBy: currentUserId,
        now: getServerNow(),
      });
      await writeWorkspaceBotChat(
        { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer },
        doc
      );
      return doc;
    },
    [currentUserId, runtime]
  );

  const renameChat = useCallback(
    async (chat: BotChatDoc, nextTitle: string | undefined) => {
      if (!runtime) throw new Error('Workspace runtime unavailable');
      const updated: BotChatDoc = {
        ...chat,
        updatedAt: getServerNow(),
      };
      if (nextTitle?.trim()) {
        (updated as { title?: string }).title = nextTitle.trim();
      } else {
        delete (updated as { title?: string }).title;
      }
      await writeWorkspaceBotChat(
        { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer },
        updated
      );
      return updated;
    },
    [runtime]
  );

  const addMember = useCallback(
    async (
      chat: BotChatDoc,
      memberUserId: string,
      names?: { readonly actorName?: string; readonly memberName?: string }
    ) => {
      if (!runtime || !currentUserId) throw new Error('Workspace runtime unavailable');
      const trimmed = memberUserId.trim();
      if (!trimmed || chat.memberUserIds.includes(trimmed)) return chat;
      const now = getServerNow();
      const updated: BotChatDoc = {
        ...chat,
        memberUserIds: [...chat.memberUserIds, trimmed],
        updatedAt: now,
      };
      await writeWorkspaceBotChat(
        { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer },
        updated
      );
      if (!chat.mainChatOf) {
        const entry = buildBotChatMemberNoticeEntry({
          id: `sys:bot-chat-member:${crypto.randomUUID()}`,
          now,
          meta: {
            action: 'added',
            actorUserId: currentUserId,
            ...(names?.actorName ? { actorName: names.actorName } : {}),
            memberUserId: trimmed,
            ...(names?.memberName ? { memberName: names.memberName } : {}),
          },
        });
        await runtime.writer.appendSessionHistory(chat.sessionId, entry).catch(() => {});
      }
      return updated;
    },
    [currentUserId, runtime]
  );

  const leaveOrDeleteChat = useCallback(
    async (chat: BotChatDoc, memberName?: string) => {
      if (!runtime || !currentUserId) throw new Error('Workspace runtime unavailable');
      const now = getServerNow();
      const outcome = applyLeaveBotChat(chat, currentUserId, now);
      const deps = { repo: runtime.repo, workspaceId: runtime.workspaceId, writer: runtime.writer };
      if (outcome.deleted) {
        await deleteWorkspaceBotChat(deps, chat.chatId);
        return { deleted: true as const };
      }
      if (outcome.chat) {
        await writeWorkspaceBotChat(deps, outcome.chat);
        if (!chat.mainChatOf) {
          const entry = buildBotChatMemberNoticeEntry({
            id: `sys:bot-chat-member:${crypto.randomUUID()}`,
            now,
            meta: {
              action: 'left',
              actorUserId: currentUserId,
              ...(memberName ? { actorName: memberName } : {}),
              memberUserId: currentUserId,
              ...(memberName ? { memberName } : {}),
            },
          });
          await runtime.writer.appendSessionHistory(chat.sessionId, entry).catch(() => {});
        }
      }
      return { deleted: false as const, chat: outcome.chat };
    },
    [currentUserId, runtime]
  );

  return {
    chats: accessibleChats,
    layout,
    setLayout,
    channelIntroSeen,
    markChannelIntroSeen,
    pinnedChatIds,
    togglePin,
    createChat,
    renameChat,
    addMember,
    leaveOrDeleteChat,
  };
}
