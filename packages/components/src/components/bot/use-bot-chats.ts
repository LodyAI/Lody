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
import { atom, useAtom, useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { acquireBotChatsRoom, peekBotChatsRoom } from '@/lib/bot-flock-rooms';
import { deleteWorkspaceBotChat, writeWorkspaceBotChat } from '@/lib/workspace-catalog-write';

export interface BotChatThreadSummary {
  readonly id: string;
  readonly label: string;
  readonly lastActivityTs?: number;
}

export type BotChannelSurfaceTab = 'chat' | 'tasks';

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
 * Shared reactive atoms so the Bot sidebar (`BotChatsHost`) and main Bot view
 * (`BotDetail` / `BotChatSurface`) stay in lockstep when toggling Channel view,
 * Compact view, Pins, read receipts, live channel threads, or channel tabs.
 */
const botChatsLayoutByKeyAtom = atom<Readonly<Record<string, BotChatLayout>>>({});
const botChatsCompactByKeyAtom = atom<Readonly<Record<string, boolean>>>({});
const botChatsIntroSeenByKeyAtom = atom<Readonly<Record<string, boolean>>>({});
const botChatsPinsByKeyAtom = atom<Readonly<Record<string, readonly string[]>>>({});
const botChatsReadAtByKeyAtom = atom<Readonly<Record<string, Readonly<Record<string, number>>>>>(
  {}
);

export const botChatThreadsByChatIdAtom = atom<
  ReadonlyMap<string, readonly BotChatThreadSummary[]>
>(new Map());

export const botActiveThreadAtom = atom<{
  readonly chatId: string;
  readonly threadRootId: string;
} | null>(null);

export const botOpenThreadRequestAtom = atom<{
  readonly chatId: string;
  readonly threadRootId: string;
  readonly label?: string;
  readonly nonce: number;
} | null>(null);

export const botChannelTabByChatIdAtom = atom<Readonly<Record<string, BotChannelSurfaceTab>>>({});

export const botChatSettingsRequestAtom = atom<{
  readonly chatId: string;
  readonly rename?: boolean;
  readonly nonce: number;
} | null>(null);

/**
 * Live subscription and mutations for the workspace Bot group-chats Flock (`{workspaceId}:bc`).
 * All reads fail closed through `canAccessBotChat`; user preferences stay local per account
 * and synchronize immediately across sidebar and main chat surfaces via Jotai atoms.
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
  const compactKey = `lody:bot-chats:compact:${userKey}:${workspaceKey}`;
  const introKey = `lody:bot-chats:channel-intro-seen:${userKey}`;
  const pinsKey = `lody:bot-chats:pins:${userKey}:${workspaceKey}`;
  const readAtKey = `lody:bot-chats:read-at:${userKey}:${workspaceKey}`;

  const [chatsMap, setChatsMap] = useState<Readonly<Record<string, BotChatDoc>>>(() =>
    enabled ? (peekBotChatsRoom(runtime) ?? {}) : {}
  );
  const [layoutByKey, setLayoutByKey] = useAtom(botChatsLayoutByKeyAtom);
  const [compactByKey, setCompactByKey] = useAtom(botChatsCompactByKeyAtom);
  const [introByKey, setIntroByKey] = useAtom(botChatsIntroSeenByKeyAtom);
  const [pinsByKey, setPinsByKey] = useAtom(botChatsPinsByKeyAtom);
  const [readAtByKey, setReadAtByKey] = useAtom(botChatsReadAtByKeyAtom);

  const layout: BotChatLayout =
    layoutByKey[layoutKey] ?? readPref<BotChatLayout>(layoutKey, 'bubbles');
  const compactView: boolean = compactByKey[compactKey] ?? readPref<boolean>(compactKey, false);
  const channelIntroSeen: boolean = introByKey[introKey] ?? readPref<boolean>(introKey, false);
  const pinnedIds: readonly string[] = useMemo(
    () => pinsByKey[pinsKey] ?? readPref<string[]>(pinsKey, []),
    [pinsByKey, pinsKey]
  );
  const readAtByChatId: Readonly<Record<string, number>> = useMemo(
    () => readAtByKey[readAtKey] ?? readPref<Record<string, number>>(readAtKey, {}),
    [readAtByKey, readAtKey]
  );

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
      writePref(layoutKey, next);
      setLayoutByKey((prev) => ({ ...prev, [layoutKey]: next }));
    },
    [layoutKey, setLayoutByKey]
  );

  const setCompactView = useCallback(
    (next: boolean) => {
      writePref(compactKey, next);
      setCompactByKey((prev) => ({ ...prev, [compactKey]: next }));
    },
    [compactKey, setCompactByKey]
  );

  const markChannelIntroSeen = useCallback(() => {
    writePref(introKey, true);
    setIntroByKey((prev) => ({ ...prev, [introKey]: true }));
  }, [introKey, setIntroByKey]);

  const togglePin = useCallback(
    (chatId: string, pinned: boolean) => {
      setPinsByKey((prev) => {
        const current = prev[pinsKey] ?? readPref<string[]>(pinsKey, []);
        const next = pinned
          ? current.includes(chatId)
            ? current
            : [chatId, ...current]
          : current.filter((id) => id !== chatId);
        writePref(pinsKey, next);
        return { ...prev, [pinsKey]: next };
      });
    },
    [pinsKey, setPinsByKey]
  );

  const markChatRead = useCallback(
    (chatId: string, atTimestamp?: number) => {
      const ts = Math.max(getServerNow(), atTimestamp ?? 0);
      setReadAtByKey((prev) => {
        const current = prev[readAtKey] ?? readPref<Record<string, number>>(readAtKey, {});
        if ((current[chatId] ?? 0) >= ts) return prev;
        const next = { ...current, [chatId]: ts };
        writePref(readAtKey, next);
        return { ...prev, [readAtKey]: next };
      });
    },
    [readAtKey, setReadAtByKey]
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
      markChatRead(doc.chatId, doc.updatedAt);
      return doc;
    },
    [currentUserId, markChatRead, runtime]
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
              ...(memberName ? { memberName: memberName } : {}),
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
    compactView,
    setCompactView,
    channelIntroSeen,
    markChannelIntroSeen,
    pinnedChatIds,
    togglePin,
    readAtByChatId,
    markChatRead,
    createChat,
    renameChat,
    addMember,
    leaveOrDeleteChat,
  };
}
