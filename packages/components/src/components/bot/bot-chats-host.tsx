import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  formatBotChatDisplayTitle,
  sortBotInboxCards,
  type BotChatDoc,
  type BotChatLayout,
  type BotId,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  ChevronDown,
  ChevronRight,
  Flag,
  Folder,
  GitBranch,
  Hash,
  Laptop,
  MoreHorizontal,
  Plus,
  Rows3,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { getAllAgentConfigAtom } from '@/atoms';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useStableNow } from '@/hooks/use-stable-now';
import { resolveBotAvatarUrl, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { getAppShareUrl } from '@/lib/app-location';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { toast } from '@/lib/toast';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import {
  BotChatChannelIntroDialog,
  BotChatCreateDialog,
  BotChatSettingsDialog,
  BotChatsSidebar,
  MenuSwitch,
  type BotChatMemberInfo,
} from './bot-chats-panel';
import {
  buildBotChatSharePath,
  computeAttentionBotChatIds,
  computeUnreadBotChatIds,
  findExistingBotChatForCreate,
} from './bot-chats-model';
import {
  BotNavigationList,
  type BotNavigationConversation,
  type BotNavigationItem,
} from './bot-navigation-list';
import { botNeedsYouDeckSelectionAtom } from './bot-needs-you-deck';
import { resolveBotAgentConfig } from './bot-run-config';
import { createBotSession } from './bot-session-lifecycle';
import {
  botActiveThreadAtom,
  botChatSettingsRequestAtom,
  botChatThreadsByChatIdAtom,
  botOpenThreadRequestAtom,
  useBotChats,
} from './use-bot-chats';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  bar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: space[2],
    minHeight: 24,
    position: 'relative',
  },
  barLabel: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.tertiaryLabel,
  },
  barActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    position: 'relative',
  },
  iconBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    width: 22,
    height: 22,
    borderRadius: radius.small,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    ':hover': {
      backgroundColor: colors.secondaryBackground,
      color: colors.label,
    },
  },
  popover: {
    position: 'absolute',
    top: '100%',
    right: 0,
    zIndex: 50,
    minWidth: 180,
    marginTop: 4,
    padding: 4,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    boxShadow: '0 8px 24px rgba(0,0,0,0.14)',
    display: 'flex',
    flexDirection: 'column',
  },
  menuItem: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 6,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    color: colors.label,
    textAlign: 'start',
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  divider: {
    height: 1,
    marginBlock: 4,
    marginInline: space[2],
    backgroundColor: colors.separator,
  },
  contextSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
    marginTop: space[1],
  },
  sectionTrigger: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    width: '100%',
    paddingBlock: 4,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    textAlign: 'start',
    ':hover': {
      color: colors.label,
    },
  },
  sectionCount: {
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 500,
    color: colors.tertiaryLabel,
  },
  sectionCountAttention: {
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 600,
    color: colors.warning,
  },
  sectionEmpty: {
    paddingBlock: 4,
    paddingInline: space[2],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  contextRow: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    paddingBlock: 5,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    textAlign: 'start',
    minWidth: 0,
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  contextRowSelected: {
    backgroundColor: colors.secondaryBackground,
    fontWeight: 500,
  },
  contextRowMuted: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  contextRowTitle: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  contextRowTime: {
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
    flexShrink: 0,
    backgroundColor: colors.tertiaryLabel,
  },
  dotBlocking: {
    backgroundColor: colors.warning,
  },
  dotWorking: {
    backgroundColor: colors.accent,
  },
  subGroupList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingLeft: space[2],
  },
});

function formatCompactAge(timestampMs: number | undefined, nowMs: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const sec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function startOfTodayMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function BotSidebarContextSections({
  botId,
  selectedSessionId = null,
  conversations,
  onSelectBot,
  onOpenConversation,
}: {
  readonly botId: BotId;
  readonly selectedSessionId?: string | null;
  readonly conversations: readonly BotNavigationConversation[];
  readonly onSelectBot: (botId: string) => void;
  readonly onOpenConversation: (botId: string, sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const nowMs = useStableNow().getTime();
  const { cards } = useBotInboxCards({ enabled: true });
  const [deckSelection, setDeckSelection] = useAtom(botNeedsYouDeckSelectionAtom);
  const [needsYouOpen, setNeedsYouOpen] = useState(true);
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [doneOpen, setDoneOpen] = useState(false);
  const [collapsedSessionGroups, setCollapsedSessionGroups] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const inboxBuckets = useMemo(() => {
    const mine = Object.values(cards).filter((c) => c.botId === botId);
    const todayStart = startOfTodayMs(nowMs);
    return {
      active: sortBotInboxCards(mine.filter((c) => c.status === 'active')),
      held: sortBotInboxCards(mine.filter((c) => c.status === 'snoozed' && c.automaticallyHeld)),
      snoozed: sortBotInboxCards(
        mine.filter((c) => c.status === 'snoozed' && !c.automaticallyHeld)
      ),
      resolved: mine
        .filter(
          (c) =>
            (c.status === 'resolved' || c.status === 'closed') &&
            (c.resolvedAt ?? c.updatedAt) >= todayStart
        )
        .sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt)),
    };
  }, [botId, cards, nowMs]);

  const activeConversations = useMemo(
    () => conversations.filter((c) => c.bucket === 'needsYou' || c.bucket === 'working'),
    [conversations]
  );
  const doneConversations = useMemo(
    () => conversations.filter((c) => c.bucket === 'accepted'),
    [conversations]
  );
  const activeSessionGroups = useMemo(() => {
    const hasAnyGroup = activeConversations.some((c) => Boolean(c.groupLabel));
    if (!hasAnyGroup) return null;
    const NO_FOLDER_KEY = '__no_folder__';
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly label: string;
        readonly kind: 'local' | 'github' | 'machine' | 'none';
        readonly items: BotNavigationConversation[];
        latestAt: number;
      }
    >();
    for (const conv of activeConversations) {
      const key = conv.groupKey ?? NO_FOLDER_KEY;
      const label = conv.groupLabel ?? t('bot.sidebar.noFolder', 'No folder');
      const kind = conv.groupKind ?? 'none';
      const existing = byKey.get(key);
      const ts = conv.latestMessageAt ?? 0;
      if (existing) {
        existing.items.push(conv);
        if (ts > existing.latestAt) existing.latestAt = ts;
      } else {
        byKey.set(key, { key, label, kind, items: [conv], latestAt: ts });
      }
    }
    return Array.from(byKey.values()).sort((a, b) => {
      if (a.key === NO_FOLDER_KEY && b.key !== NO_FOLDER_KEY) return 1;
      if (b.key === NO_FOLDER_KEY && a.key !== NO_FOLDER_KEY) return -1;
      return b.latestAt - a.latestAt || a.label.localeCompare(b.label);
    });
  }, [activeConversations, t]);

  const toggleSessionGroup = (groupKey: string) => {
    setCollapsedSessionGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

  const renderSessionRow = (conv: BotNavigationConversation, isDone = false) => (
    <button
      key={conv.id}
      type="button"
      draggable
      data-bot-sidebar-session={conv.id}
      onDragStart={(event) =>
        startSessionMentionDrag(event, {
          sessionId: conv.id,
          title: conv.title,
          placeable: false,
        })
      }
      onClick={() => onOpenConversation(botId, conv.id)}
      {...stylex.props(
        styles.contextRow,
        selectedSessionId === conv.id && styles.contextRowSelected
      )}
    >
      <span
        aria-hidden="true"
        {...stylex.props(
          styles.dot,
          !isDone && conv.bucket === 'needsYou' && styles.dotBlocking,
          !isDone && conv.bucket === 'working' && styles.dotWorking
        )}
      />
      <span {...stylex.props(styles.contextRowTitle)} title={conv.title}>
        {conv.title}
      </span>
      {conv.latestMessageAt ? (
        <span {...stylex.props(styles.contextRowTime)}>
          {formatCompactAge(conv.latestMessageAt, nowMs)}
        </span>
      ) : null}
    </button>
  );

  const openDeckBucket = (bucket: 'active' | 'held' | 'snoozed' | 'resolved', cardId: string) => {
    setDeckSelection({ botId, bucket, cardId });
    onSelectBot(botId);
  };

  return (
    <>
      <div {...stylex.props(styles.divider)} />
      <section
        aria-label={t('inbox.bot.needsYou', 'Needs you')}
        data-bot-sidebar-section="needs-you"
        {...stylex.props(styles.contextSection)}
      >
        <button
          type="button"
          aria-expanded={needsYouOpen}
          onClick={() => setNeedsYouOpen((v) => !v)}
          {...stylex.props(styles.sectionTrigger)}
        >
          <span>{t('inbox.bot.needsYou', 'Needs you')}</span>
          {inboxBuckets.active.length > 0 ? (
            <span {...stylex.props(styles.sectionCountAttention)}>
              {inboxBuckets.active.length}
            </span>
          ) : null}
          {needsYouOpen ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
        </button>

        {needsYouOpen ? (
          <>
            {inboxBuckets.active.length === 0 ? (
              <div {...stylex.props(styles.sectionEmpty)}>
                {t('inbox.bot.nothingWaiting', 'Nothing waiting on you')}
              </div>
            ) : (
              inboxBuckets.active.map((card) => {
                const isSelected =
                  deckSelection?.botId === botId &&
                  deckSelection.bucket === 'active' &&
                  deckSelection.cardId === card.id;
                return (
                  <button
                    key={card.id}
                    type="button"
                    data-bot-sidebar-inbox-card={card.id}
                    onClick={() => openDeckBucket('active', card.id)}
                    {...stylex.props(styles.contextRow, isSelected && styles.contextRowSelected)}
                  >
                    <span
                      aria-hidden="true"
                      {...stylex.props(styles.dot, card.isBlocking && styles.dotBlocking)}
                    />
                    <span {...stylex.props(styles.contextRowTitle)} title={card.title}>
                      {card.title}
                    </span>
                    <span {...stylex.props(styles.contextRowTime)}>
                      {formatCompactAge(card.engagedAt ?? card.updatedAt, nowMs)}
                    </span>
                  </button>
                );
              })
            )}

            {inboxBuckets.held.length > 0 ? (
              <button
                type="button"
                data-bot-sidebar-inbox-bucket="held"
                onClick={() => openDeckBucket('held', inboxBuckets.held[0]!.id)}
                {...stylex.props(styles.contextRow, styles.contextRowMuted)}
              >
                <span>{t('inbox.bot.onHold', 'On hold')}</span>
                <span {...stylex.props(styles.sectionCount)}>{inboxBuckets.held.length}</span>
              </button>
            ) : null}

            {inboxBuckets.snoozed.length > 0 ? (
              <button
                type="button"
                data-bot-sidebar-inbox-bucket="snoozed"
                onClick={() => openDeckBucket('snoozed', inboxBuckets.snoozed[0]!.id)}
                {...stylex.props(styles.contextRow, styles.contextRowMuted)}
              >
                <span>{t('inbox.bot.snoozed', 'Snoozed')}</span>
                <span {...stylex.props(styles.sectionCount)}>{inboxBuckets.snoozed.length}</span>
              </button>
            ) : null}

            {inboxBuckets.resolved.length > 0 ? (
              <button
                type="button"
                data-bot-sidebar-inbox-bucket="resolved"
                onClick={() => openDeckBucket('resolved', inboxBuckets.resolved[0]!.id)}
                {...stylex.props(styles.contextRow, styles.contextRowMuted)}
              >
                <span>{t('inbox.bot.resolvedToday', 'Resolved today')}</span>
                <span {...stylex.props(styles.sectionCount)}>{inboxBuckets.resolved.length}</span>
              </button>
            ) : null}
          </>
        ) : null}
      </section>

      <section
        aria-label={t('bot.sidebar.sessions', 'Sessions')}
        data-bot-sidebar-section="sessions"
        {...stylex.props(styles.contextSection)}
      >
        <button
          type="button"
          aria-expanded={sessionsOpen}
          onClick={() => setSessionsOpen((v) => !v)}
          {...stylex.props(styles.sectionTrigger)}
        >
          <span>{t('bot.sidebar.sessions', 'Sessions')}</span>
          {sessionsOpen ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
        </button>

        {sessionsOpen ? (
          <>
            {activeConversations.length === 0 && doneConversations.length === 0 ? (
              <div {...stylex.props(styles.sectionEmpty)}>
                {t('bot.sidebar.noSessions', 'No delegated sessions yet')}
              </div>
            ) : null}

            {activeSessionGroups
              ? activeSessionGroups.map((group) => {
                  const isCollapsed = collapsedSessionGroups[group.key] === true;
                  const GroupIcon =
                    group.kind === 'github'
                      ? GitBranch
                      : group.kind === 'machine'
                        ? Laptop
                        : Folder;
                  return (
                    <div key={group.key} data-bot-sidebar-session-group={group.key}>
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        data-bot-sidebar-session-group-toggle={group.key}
                        onClick={() => toggleSessionGroup(group.key)}
                        {...stylex.props(styles.contextRow, styles.contextRowMuted)}
                      >
                        {isCollapsed ? (
                          <ChevronRight size={12} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={12} aria-hidden="true" />
                        )}
                        <GroupIcon size={12} aria-hidden="true" />
                        <span {...stylex.props(styles.contextRowTitle)} title={group.label}>
                          {group.label}
                        </span>
                        <span {...stylex.props(styles.sectionCount)}>{group.items.length}</span>
                      </button>
                      {!isCollapsed ? (
                        <div {...stylex.props(styles.subGroupList)}>
                          {group.items.map((conv) => renderSessionRow(conv))}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              : activeConversations.map((conv) => renderSessionRow(conv))}

            {doneConversations.length > 0 ? (
              <>
                <button
                  type="button"
                  aria-expanded={doneOpen}
                  data-bot-sidebar-sessions-done-toggle=""
                  onClick={() => setDoneOpen((v) => !v)}
                  {...stylex.props(styles.contextRow, styles.contextRowMuted)}
                >
                  {doneOpen ? (
                    <ChevronDown size={12} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12} aria-hidden="true" />
                  )}
                  <Flag size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.contextRowTitle)}>
                    {t('bot.board.done', 'Done')}
                  </span>
                  <span {...stylex.props(styles.sectionCount)}>{doneConversations.length}</span>
                </button>
                {doneOpen ? (
                  <div {...stylex.props(styles.subGroupList)}>
                    {doneConversations.map((conv) => renderSessionRow(conv, true))}
                  </div>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
      </section>
    </>
  );
}

/**
 * Unified Bot sidebar host replacing the bare `BotNavigationList` mount in `loro-app-sidebar.tsx`.
 * Preserves the existing 10-dot orbit ring, Team Bots, `+ New Specialist Bot`, and Today drag rows
 * while layering Devin's `bubbles` <-> `rows` (Channel view) switch, `{workspaceId}:bc` group chats,
 * create/settings/intro modals, and leave/delete semantics on top.
 */
export function BotChatsHost({
  primary,
  personal,
  team,
  selectedBotId,
  selectedChatId = null,
  selectedSessionId = null,
  showConversations,
  workspaceSlug,
  onSelectBot,
  onSelectChat,
  onEditBot,
  onOpenConversation,
  onCreatePrimary,
  onCreateBot,
}: {
  primary: BotNavigationItem | null;
  personal: readonly BotNavigationItem[];
  team: readonly BotNavigationItem[];
  selectedBotId: string | null;
  selectedChatId?: string | null;
  selectedSessionId?: string | null;
  showConversations: boolean;
  workspaceSlug?: string | null;
  onSelectBot: (botId: string) => void;
  onSelectChat: (botId: string, chatId: string) => void;
  onEditBot: (botId: string) => void;
  onOpenConversation: (botId: string, sessionId: string) => void;
  onCreatePrimary: () => void;
  onCreateBot: (visibility: 'private' | 'workspace') => void;
}) {
  const { t } = useTranslation();
  const currentUserId = useWorkspaceLocalAccountId() ?? '';
  const { members } = useWorkspaceMembers();
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const { createSession } = useSessionActions();
  const { copyTextToClipboard } = useWindowClipboard();
  const { primaryBot, specialistBots, sharedBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { cards: inboxCards } = useBotInboxCards({ enabled: true });
  const threadsByChatId = useAtomValue(botChatThreadsByChatIdAtom);
  const activeThread = useAtomValue(botActiveThreadAtom);
  const setOpenThreadRequest = useSetAtom(botOpenThreadRequestAtom);
  const [settingsRequest, setSettingsRequest] = useAtom(botChatSettingsRequestAtom);

  const allBots = useMemo(
    () => [...(primaryBot ? [primaryBot] : []), ...specialistBots, ...sharedBots],
    [primaryBot, sharedBots, specialistBots]
  );
  const botsById = useMemo(() => {
    const map = new Map<BotId, WorkspaceBot>();
    for (const bot of allBots) map.set(bot.id, bot);
    return map;
  }, [allBots]);
  const ownedBots = useMemo(
    () => allBots.filter((bot) => !bot.isArchived && bot.ownerUserId === currentUserId),
    [allBots, currentUserId]
  );

  const botChats = useBotChats({
    currentUserId,
    botsById,
    enabled: allBots.length > 0,
  });

  // Synthesize virtual main-chat entries for existing Bots with no explicit `{workspaceId}:bc` row yet.
  const combinedChats = useMemo<BotChatDoc[]>(() => {
    const existingMainBotIds = new Set(
      botChats.chats.filter((c) => Boolean(c.mainChatOf)).map((c) => c.mainChatOf!)
    );
    const virtualMains: BotChatDoc[] = allBots
      .filter((bot) => !bot.isArchived && !existingMainBotIds.has(bot.id))
      .map((bot) => ({
        v: 1,
        chatId: `main:${bot.id}`,
        botId: bot.id,
        sessionId: bot.activeSessionId,
        mainChatOf: bot.id,
        memberUserIds: [bot.ownerUserId],
        createdBy: bot.ownerUserId,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt,
      }));
    return [...virtualMains, ...botChats.chats];
  }, [allBots, botChats.chats]);

  const botAvatarUrlsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of allBots) {
      const url = resolveBotAvatarUrl(bot, avatarsByBotId);
      if (url) map.set(bot.id, url);
    }
    return map;
  }, [allBots, avatarsByBotId]);

  const memberInfoById = useMemo(() => {
    const map = new Map<string, BotChatMemberInfo>();
    for (const m of members) {
      map.set(m.userId, {
        userId: m.userId,
        name: resolveWorkspaceMemberDisplayName([m], m.userId) || m.userId,
        avatarUrl: m.image ?? null,
      });
    }
    return map;
  }, [members]);

  const resolveMember = useCallback(
    (userId: string): BotChatMemberInfo =>
      memberInfoById.get(userId) ?? { userId, name: userId, avatarUrl: null },
    [memberInfoById]
  );

  const eligibleMembers = useMemo(
    () => Array.from(memberInfoById.values()).filter((m) => m.userId !== currentUserId),
    [currentUserId, memberInfoById]
  );

  const [menuOpen, setMenuOpen] = useState(false);
  const [introOpen, setIntroOpen] = useState(false);
  const [createState, setCreateState] = useState<{
    open: boolean;
    defaultBotId?: BotId;
    botFixed?: boolean;
  }>({ open: false });
  const [settingsState, setSettingsState] = useState<{
    open: boolean;
    chatId: string | null;
    rename?: boolean;
  }>({ open: false, chatId: null });

  const isChannelView = botChats.layout === 'rows';
  const hasGroupChats = botChats.chats.length > 0;
  const effectiveSelectedChatId =
    selectedChatId ?? (selectedBotId ? `main:${selectedBotId}` : null);

  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsState({
      open: true,
      chatId: settingsRequest.chatId,
      rename: settingsRequest.rename,
    });
    setSettingsRequest(null);
  }, [setSettingsRequest, settingsRequest]);

  const unreadChatIds = useMemo(
    () => computeUnreadBotChatIds(combinedChats, botChats.readAtByChatId),
    [botChats.readAtByChatId, combinedChats]
  );
  const attentionChatIds = useMemo(
    () => computeAttentionBotChatIds(combinedChats, inboxCards),
    [combinedChats, inboxCards]
  );

  useEffect(() => {
    if (!effectiveSelectedChatId) return;
    const current = combinedChats.find((c) => c.chatId === effectiveSelectedChatId);
    if (current) {
      botChats.markChatRead(current.chatId, current.updatedAt);
    }
  }, [botChats.markChatRead, combinedChats, effectiveSelectedChatId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-bot-chats-host-menu]')) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const handleToggleLayout = useCallback(
    (next: BotChatLayout) => {
      botChats.setLayout(next);
      if (next === 'rows' && !botChats.channelIntroSeen) {
        setIntroOpen(true);
      }
    },
    [botChats]
  );

  const handleCreateChat = useCallback(
    async (input: {
      readonly botId: BotId;
      readonly title: string;
      readonly memberUserIds: readonly string[];
    }) => {
      const bot = botsById.get(input.botId);
      if (!bot || !currentUserId) return;
      const existing = findExistingBotChatForCreate({
        chats: combinedChats,
        botId: input.botId,
        memberUserIds: input.memberUserIds,
        currentUserId,
        layout: botChats.layout,
      });
      if (existing) {
        if (existing.mainChatOf) onSelectBot(existing.botId);
        else onSelectChat(existing.botId, existing.chatId);
        return;
      }
      const chatId = `chat_${uuid().replace(/-/g, '').slice(0, 16)}`;
      const sessionTitle = input.title || `${bot.name} group chat`;
      const { agentConfig, fallbackAgentConfigId } = resolveBotAgentConfig(agentConfigs, {
        machineId: bot.machineId,
        agentConfigId: bot.agentConfigId,
      });
      const created = await createBotSession(createSession, {
        userId: currentUserId,
        machineId: bot.machineId,
        botId: bot.id,
        title: sessionTitle,
        contextKey: `group:${chatId}`,
        agentConfig,
        fallbackAgentConfigId,
      });
      await botChats.createChat({
        chatId,
        botId: bot.id,
        sessionId: created.sessionId,
        title: input.title || undefined,
        memberUserIds: input.memberUserIds,
      });
      onSelectChat(bot.id, chatId);
    },
    [
      agentConfigs,
      botChats,
      botsById,
      combinedChats,
      createSession,
      currentUserId,
      onSelectBot,
      onSelectChat,
    ]
  );

  const handleSelectChat = useCallback(
    (chatId: string) => {
      const chat = combinedChats.find((c) => c.chatId === chatId);
      if (!chat) return;
      botChats.markChatRead(chat.chatId, chat.updatedAt);
      if (chat.mainChatOf) {
        onSelectBot(chat.botId);
        return;
      }
      onSelectChat(chat.botId, chat.chatId);
    },
    [botChats, combinedChats, onSelectBot, onSelectChat]
  );

  const handleSelectThread = useCallback(
    (chatId: string, threadRootId: string, label?: string) => {
      handleSelectChat(chatId);
      setOpenThreadRequest({
        chatId,
        threadRootId,
        ...(label ? { label } : {}),
        nonce: Date.now(),
      });
    },
    [handleSelectChat, setOpenThreadRequest]
  );

  const handleCopyLink = useCallback(
    (chatId: string) => {
      const chat = combinedChats.find((c) => c.chatId === chatId);
      if (!chat || !workspaceSlug) return;
      const path = buildBotChatSharePath(workspaceSlug, chat);
      if (!path) return;
      void copyTextToClipboard(getAppShareUrl(path));
      toast.success(t('common.copied', 'Copied link'));
    },
    [combinedChats, copyTextToClipboard, t, workspaceSlug]
  );

  const handleCopyThreadLink = useCallback(
    (chatId: string, threadRootId: string) => {
      const chat = combinedChats.find((c) => c.chatId === chatId);
      if (!chat || !workspaceSlug) return;
      const basePath = buildBotChatSharePath(workspaceSlug, chat);
      if (!basePath) return;
      const sep = basePath.includes('?') ? '&' : '?';
      void copyTextToClipboard(
        getAppShareUrl(`${basePath}${sep}thread=${encodeURIComponent(threadRootId)}`)
      );
      toast.success(t('common.copied', 'Copied link'));
    },
    [combinedChats, copyTextToClipboard, t, workspaceSlug]
  );

  const settingsChat = settingsState.chatId
    ? (combinedChats.find((c) => c.chatId === settingsState.chatId) ?? null)
    : null;
  const settingsBot = settingsChat ? botsById.get(settingsChat.botId) : null;
  const settingsMembers = settingsChat ? settingsChat.memberUserIds.map(resolveMember) : [];
  const settingsAddable = settingsChat
    ? eligibleMembers.filter((m) => !settingsChat.memberUserIds.includes(m.userId))
    : [];

  const allNavItems = useMemo(
    () =>
      [primary, ...personal, ...team].filter((item): item is BotNavigationItem => Boolean(item)),
    [personal, primary, team]
  );
  const activeNavItem = useMemo(
    () =>
      (selectedBotId ? allNavItems.find((item) => item.id === selectedBotId) : undefined) ??
      allNavItems[0] ??
      null,
    [allNavItems, selectedBotId]
  );

  return (
    <div {...stylex.props(styles.root)} data-bot-chats-host={botChats.layout}>
      {allBots.length > 0 ? (
        <div {...stylex.props(styles.bar)}>
          <span {...stylex.props(styles.barLabel)}>
            {isChannelView ? t('chats.title', 'Channels') : t('bot.navigation.title', 'Bots')}
          </span>
          <div {...stylex.props(styles.barActions)}>
            {ownedBots.length > 0 && (!isChannelView || combinedChats.length === 0) ? (
              <button
                type="button"
                title={
                  isChannelView
                    ? t('chats.newChannel', 'New channel')
                    : t('chats.newChat', 'New chat')
                }
                aria-label={
                  isChannelView
                    ? t('chats.newChannel', 'New channel')
                    : t('chats.newChat', 'New chat')
                }
                onClick={() => setCreateState({ open: true, defaultBotId: ownedBots[0]?.id })}
                {...stylex.props(styles.iconBtn)}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={t('chats.more', 'More options')}
              data-bot-chats-host-menu=""
              onClick={() => setMenuOpen((v) => !v)}
              {...stylex.props(styles.iconBtn)}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
            {menuOpen ? (
              <div {...stylex.props(styles.popover)} role="menu" data-bot-chats-host-menu="">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={isChannelView}
                  onClick={() => {
                    setMenuOpen(false);
                    handleToggleLayout(isChannelView ? 'bubbles' : 'rows');
                  }}
                  {...stylex.props(styles.menuItem)}
                >
                  <Hash size={13} aria-hidden="true" />
                  <span style={{ flex: 1 }}>{t('sidebar.channelView', 'Channel view')}</span>
                  <MenuSwitch checked={isChannelView} />
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={botChats.compactView}
                  onClick={() => {
                    setMenuOpen(false);
                    botChats.setCompactView(!botChats.compactView);
                  }}
                  {...stylex.props(styles.menuItem)}
                >
                  <Rows3 size={13} aria-hidden="true" />
                  <span style={{ flex: 1 }}>{t('sidebar.compactView', 'Compact view')}</span>
                  <MenuSwitch checked={botChats.compactView} />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {isChannelView ? (
        <BotChatsSidebar
          layout="rows"
          compact={botChats.compactView}
          hideHeader
          chats={combinedChats}
          botsById={botsById}
          botAvatarsById={botAvatarUrlsById}
          currentUserId={currentUserId}
          selectedChatId={effectiveSelectedChatId}
          openThreadId={
            activeThread && activeThread.chatId === effectiveSelectedChatId
              ? activeThread.threadRootId
              : null
          }
          pinnedChatIds={botChats.pinnedChatIds}
          unreadChatIds={unreadChatIds}
          attentionChatIds={attentionChatIds}
          threadsByChatId={threadsByChatId}
          resolveMember={resolveMember}
          onToggleLayout={handleToggleLayout}
          onToggleCompact={botChats.setCompactView}
          onSelectChat={handleSelectChat}
          onSelectThread={handleSelectThread}
          onCopyThreadLink={handleCopyThreadLink}
          onTogglePin={botChats.togglePin}
          onMarkRead={(id) => botChats.markChatRead(id)}
          onCopyLink={handleCopyLink}
          onOpenCreate={(botId, botFixed) =>
            setCreateState({ open: true, defaultBotId: botId ?? ownedBots[0]?.id, botFixed })
          }
          onOpenSettings={(chatId, rename) => setSettingsState({ open: true, chatId, rename })}
          onOpenBotSettings={(botId) => onEditBot(botId)}
          onRequestLeaveOrDelete={(chatId) => {
            const target = combinedChats.find((c) => c.chatId === chatId);
            if (!target || target.chatId.startsWith('main:')) return;
            void botChats
              .leaveOrDeleteChat(target, resolveMember(currentUserId).name)
              .then((res) => {
                if (res.deleted || selectedChatId === chatId) onSelectBot(target.botId);
              });
          }}
        />
      ) : (
        <>
          <BotNavigationList
            primary={primary}
            personal={personal}
            team={team}
            selectedBotId={selectedBotId}
            showConversations={showConversations}
            excludeSelectedBotConversations={Boolean(activeNavItem)}
            onSelectBot={onSelectBot}
            onEditBot={onEditBot}
            onOpenConversation={onOpenConversation}
            onCreatePrimary={onCreatePrimary}
            onCreateBot={onCreateBot}
          />
          {activeNavItem ? (
            <BotSidebarContextSections
              botId={activeNavItem.id as BotId}
              selectedSessionId={selectedSessionId}
              conversations={activeNavItem.conversations}
              onSelectBot={onSelectBot}
              onOpenConversation={onOpenConversation}
            />
          ) : null}
          {hasGroupChats ? (
            <>
              <div {...stylex.props(styles.divider)} />
              <BotChatsSidebar
                layout="bubbles"
                compact={botChats.compactView}
                hideHeader
                chats={botChats.chats}
                botsById={botsById}
                botAvatarsById={botAvatarUrlsById}
                currentUserId={currentUserId}
                selectedChatId={selectedChatId}
                pinnedChatIds={botChats.pinnedChatIds}
                unreadChatIds={unreadChatIds}
                attentionChatIds={attentionChatIds}
                resolveMember={resolveMember}
                onToggleLayout={handleToggleLayout}
                onToggleCompact={botChats.setCompactView}
                onSelectChat={handleSelectChat}
                onTogglePin={botChats.togglePin}
                onMarkRead={(id) => botChats.markChatRead(id)}
                onCopyLink={handleCopyLink}
                onOpenCreate={(botId, botFixed) =>
                  setCreateState({
                    open: true,
                    defaultBotId: botId ?? ownedBots[0]?.id,
                    botFixed,
                  })
                }
                onOpenSettings={(chatId, rename) =>
                  setSettingsState({ open: true, chatId, rename })
                }
                onOpenBotSettings={(botId) => onEditBot(botId)}
                onRequestLeaveOrDelete={(chatId) => {
                  const target = botChats.chats.find((c) => c.chatId === chatId);
                  if (!target) return;
                  void botChats
                    .leaveOrDeleteChat(target, resolveMember(currentUserId).name)
                    .then((res) => {
                      if (res.deleted || selectedChatId === chatId) onSelectBot(target.botId);
                    });
                }}
              />
            </>
          ) : null}
        </>
      )}

      <BotChatChannelIntroDialog
        open={introOpen}
        onClose={() => {
          setIntroOpen(false);
          botChats.markChannelIntroSeen();
        }}
      />

      <BotChatCreateDialog
        open={createState.open}
        onOpenChange={(open) => setCreateState((prev) => ({ ...prev, open }))}
        ownedBots={ownedBots}
        eligibleMembers={eligibleMembers}
        defaultBotId={createState.defaultBotId}
        botFixed={createState.botFixed}
        isChannelView={isChannelView}
        onCreate={handleCreateChat}
      />

      {settingsChat ? (
        <BotChatSettingsDialog
          open={settingsState.open}
          onOpenChange={(open) => setSettingsState((prev) => ({ ...prev, open }))}
          chat={settingsChat}
          bot={settingsBot}
          botAvatarUrl={settingsBot ? botAvatarUrlsById.get(settingsBot.id) : null}
          currentUserId={currentUserId}
          members={settingsMembers}
          addableMembers={settingsAddable}
          displayName={formatBotChatDisplayTitle({
            chat: settingsChat,
            botName: settingsBot?.name ?? 'Bot',
            currentUserId,
            resolveMemberName: (id) => resolveMember(id).name,
            mode: botChats.layout,
          })}
          isChannelView={isChannelView}
          initiallyEditingName={settingsState.rename}
          onOpenBotSettings={(id) => onEditBot(id)}
          onRename={async (nextTitle) => {
            if (settingsChat.chatId.startsWith('main:')) return;
            await botChats.renameChat(settingsChat, nextTitle);
          }}
          onAddPerson={async (userId) => {
            if (settingsChat.chatId.startsWith('main:')) return;
            const actorName = resolveMember(currentUserId).name;
            const memberName = resolveMember(userId).name;
            await botChats.addMember(settingsChat, userId, { actorName, memberName });
            toast.success(
              t('chats.memberAdded', '{{actor}} added {{member}}', {
                actor: actorName,
                member: memberName,
              })
            );
          }}
          onLeaveOrDelete={async () => {
            if (settingsChat.chatId.startsWith('main:')) return;
            const res = await botChats.leaveOrDeleteChat(
              settingsChat,
              resolveMember(currentUserId).name
            );
            if (res.deleted || selectedChatId === settingsChat.chatId) {
              onSelectBot(settingsChat.botId);
            }
          }}
        />
      ) : null}
    </div>
  );
}
