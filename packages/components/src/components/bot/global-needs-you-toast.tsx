import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  findBotMemberChatSession,
  isSessionOwnedByBotWorkItems,
  readSessionPendingDecision,
  type BotCollabRequestDoc,
  type BotId,
  type BotWorkItemDoc,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceBot,
} from '@lody/shared';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import {
  resolveWorkspaceMemberDisplayName,
  type WorkspaceMemberDisplayLike,
} from './bot-collab-request-send';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { Hand, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import type { SessionSendState } from '@/lib/session-send-status';
import { isSessionInMyScope } from '@/lib/session-visibility';

/** How long a newly arrived global Needs-You toast stays visible before settling. */
export const GLOBAL_NEEDS_YOU_TOAST_MS = 8000;

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const INK_HOVER = `color-mix(in oklab, ${colors.label}, ${colors.background} 10%)`;
const INK_MUTED = `color-mix(in oklab, ${colors.background} 65%, ${colors.label})`;
const DISMISS_HOVER = `color-mix(in oklab, ${colors.background} 16%, transparent)`;

const toastPopIn = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(-8px) scale(0.92)' },
  '65%': { opacity: 1, transform: 'translateY(0) scale(1.015)' },
  '100%': { opacity: 1, transform: 'translateY(0) scale(1)' },
});

const dotPulse = stylex.keyframes({
  '0%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 70%)` },
  '70%': { boxShadow: `0 0 0 6px color-mix(in oklab, transparent, ${colors.warning} 0%)` },
  '100%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 0%)` },
});

const styles = stylex.create({
  anchorTopLeft: {
    position: 'absolute',
    top: 52,
    left: 16,
    zIndex: 45,
    maxWidth: 'min(420px, calc(100% - 32px))',
    pointerEvents: 'none',
  },
  toastShell: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    minWidth: 0,
    paddingBlock: 6,
    paddingInlineStart: 8,
    paddingInlineEnd: 8,
    borderRadius: 24,
    cornerShape: corner.round,
    backgroundColor: colors.label,
    boxShadow: shadow.large,
    color: colors.background,
    transformOrigin: 'top left',
    animationName: { default: toastPopIn, [REDUCED_MOTION]: 'none' },
    animationDuration: '420ms',
    animationTimingFunction: SPRING,
  },
  toastMainBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flex: 1,
    minWidth: 0,
    paddingBlock: 2,
    paddingInlineStart: 0,
    paddingInlineEnd: 4,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': INK_HOVER },
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  avatar: {
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.background} 92%, transparent)`,
    objectFit: 'contain',
  },
  avatarCover: {
    objectFit: 'cover',
  },
  iconCircle: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.warning} 20%, transparent)`,
    color: colors.warning,
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    flex: 1,
    minWidth: 0,
  },
  eyebrow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.warning,
  },
  eyebrowText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  pulseDot: {
    width: 6,
    height: 6,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    animationName: { default: dotPulse, [REDUCED_MOTION]: 'none' },
    animationDuration: '2s',
    animationIterationCount: 'infinite',
  },
  extraBadge: {
    flexShrink: 0,
    paddingInline: 5,
    paddingBlock: 1,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.background} 16%, transparent)`,
    color: colors.background,
    fontSize: 10,
    lineHeight: '14px',
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },
  title: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
  },
  actionChip: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    height: 26,
    paddingInline: 11,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.background} 18%, transparent)`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
  },
  dismissBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    flexShrink: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': DISMISS_HOVER },
    color: { default: INK_MUTED, ':hover': colors.background },
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
  },
});

export type GlobalNeedsYouKind = 'decision' | 'permission' | 'failed' | 'collab_request';

export interface GlobalNeedsYouItem {
  readonly key: string;
  readonly kind: GlobalNeedsYouKind;
  readonly targetSessionId: string;
  readonly botId: BotId | null;
  readonly botSessionId: string | null;
  readonly botName: string | null;
  readonly botAvatarUrl: string | null;
  readonly title: string;
  readonly createdAt: number;
  /** True when the user is already viewing this session or its owning Bot conversation. */
  readonly suppressedOnCurrentView: boolean;
}

/** Extracts the active session or Bot ID from a workspace route pathname. */
export function extractActiveSessionIdFromPathname(pathname: string): string | null {
  const sessionMatch = pathname.match(/\/sessions\/([^/?#]+)/);
  if (sessionMatch?.[1]) return decodeURIComponent(sessionMatch[1]);
  const botMatch = pathname.match(/\/bots\/([^/?#]+)/);
  if (botMatch?.[1] && botMatch[1] !== 'new') return decodeURIComponent(botMatch[1]);
  return null;
}

/**
 * Collects off-screen tasks and Bot decisions currently waiting on the user.
 * Automatically suppresses items belonging to the currently viewed session or
 * Bot conversation (where the top-center Needs-You Dynamic Island is already active).
 */
export function collectGlobalNeedsYouItems(options: {
  sessions: readonly SessionMeta[];
  bots?: readonly WorkspaceBot[];
  botWorkItemsByBotId?: Readonly<Record<string, Readonly<Record<string, BotWorkItemDoc>>>>;
  botRequestsByBotId?: Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>;
  members?: readonly WorkspaceMemberDisplayLike[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  currentUserId: string | null | undefined;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
  currentSessionId: string | null;
}): GlobalNeedsYouItem[] {
  const {
    sessions,
    bots = [],
    botWorkItemsByBotId,
    botRequestsByBotId,
    members,
    childSessionsByParent,
    currentUserId,
    liveSessionStatuses,
    sendStates,
    currentSessionId,
  } = options;

  const sessionsById = new Map<string, SessionMeta>();
  for (const session of sessions) {
    sessionsById.set(session.id, session);
  }

  const botsByActiveSessionId = new Map<
    string,
    { bot: WorkspaceBot; session: SessionMeta; isOwner: boolean }
  >();
  const botsById = new Map<string, { bot: WorkspaceBot; session: SessionMeta; isOwner: boolean }>();
  if (currentUserId) {
    for (const bot of bots) {
      if (!canReadWorkspaceBot(bot, currentUserId)) continue;
      const isOwner = canManageWorkspaceBot(bot, currentUserId);
      const session = isOwner
        ? (sessionsById.get(bot.activeSessionId) ?? null)
        : findBotMemberChatSession(sessions, bot, currentUserId);
      if (!session || session.isArchived) continue;
      const entry = { bot, session, isOwner };
      botsByActiveSessionId.set(session.id, entry);
      botsById.set(bot.id, entry);
    }
  }

  const out: GlobalNeedsYouItem[] = [];

  // 1. Bot decision cards emitted since the user last read that Bot.
  for (const { bot, session: botSession } of botsByActiveSessionId.values()) {
    const pendingDecision = readSessionPendingDecision(botSession);
    if (!pendingDecision) continue;
    const lastReadAt = typeof botSession.lastReadAt === 'number' ? botSession.lastReadAt : 0;
    if (pendingDecision.at <= lastReadAt) continue;
    out.push({
      key: `decision:${botSession.id}:${pendingDecision.at}`,
      kind: 'decision',
      targetSessionId: botSession.id,
      botId: bot.id,
      botSessionId: botSession.id,
      botName: bot.name,
      botAvatarUrl: bot.avatarUrl ?? null,
      title: pendingDecision.title || botSession.title?.trim() || bot.name,
      createdAt: pendingDecision.at,
      suppressedOnCurrentView: currentSessionId === bot.id || currentSessionId === botSession.id,
    });
  }

  // 1b. Incoming cross-member Bot collaboration requests waiting on the owner's approval or draft send.
  if (currentUserId && botRequestsByBotId) {
    for (const [toBotId, reqMap] of Object.entries(botRequestsByBotId)) {
      const botEntry = botsById.get(toBotId);
      if (!botEntry || !botEntry.isOwner) continue;
      for (const req of Object.values(reqMap)) {
        if (req.toOwnerUserId !== currentUserId) continue;
        if (req.status !== 'pending' && req.status !== 'draft_ready') continue;
        const senderLabel =
          resolveWorkspaceMemberDisplayName(members, req.fromUserId) ||
          req.fromUserName?.trim() ||
          req.fromUserId;
        const snippet = req.prompt.length > 64 ? `${req.prompt.slice(0, 64)}…` : req.prompt;
        out.push({
          key: `collab_request:${req.id}:${req.status}`,
          kind: 'collab_request',
          targetSessionId: botEntry.session.id,
          botId: botEntry.bot.id,
          botSessionId: botEntry.session.id,
          botName: botEntry.bot.name,
          botAvatarUrl: botEntry.bot.avatarUrl ?? null,
          title: `${senderLabel}: ${snippet}`,
          createdAt: req.updatedAt || req.createdAt,
          suppressedOnCurrentView:
            currentSessionId === botEntry.bot.id || currentSessionId === botEntry.session.id,
        });
      }
    }
  }

  // 2. Active sessions / Bot child tasks waiting on permission, user input, or failed send.
  for (const session of sessions) {
    if (session.isArchived) continue;
    if (!isSessionInMyScope(session, currentUserId)) continue;

    // Identify owning Bot (if any) so we show its identity and suppress when already viewing that Bot.
    let ownerBot: { bot: WorkspaceBot; session: SessionMeta } | null = null;
    if (session.openedByBotId && botsById.has(session.openedByBotId)) {
      ownerBot = botsById.get(session.openedByBotId)!;
    } else {
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && botsByActiveSessionId.has(directOwnerId)) {
        ownerBot = botsByActiveSessionId.get(directOwnerId)!;
      } else if (botsByActiveSessionId.size > 0) {
        for (const candidate of botsByActiveSessionId.values()) {
          if (
            isSessionOwnedByBotWorkItems(
              session,
              candidate.session.id,
              candidate.isOwner ? botWorkItemsByBotId?.[candidate.bot.id] : undefined,
              candidate.isOwner ? candidate.bot.id : null
            )
          ) {
            ownerBot = candidate;
            break;
          }
        }
      }
    }

    const activity = getEffectiveSessionActivitySummary(
      session,
      childSessionsByParent,
      liveSessionStatuses
    );
    const sendState = sendStates[session.id] ?? null;
    const awaitingUserSince =
      typeof session.awaitingUserSince === 'number' && session.awaitingUserSince > 0
        ? session.awaitingUserSince
        : null;
    const isFailed = sendState === 'failed';
    const isWaitingPermission = activity.isWaitingPermission;

    if (!isFailed && !isWaitingPermission && awaitingUserSince === null) {
      continue;
    }

    const kind: GlobalNeedsYouKind = isFailed ? 'failed' : 'permission';
    const key = isFailed
      ? `failed:${session.id}`
      : `await:${session.id}:${awaitingUserSince ?? 'live'}`;
    const createdAt =
      awaitingUserSince ?? activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0);
    const suppressedOnCurrentView =
      currentSessionId === session.id ||
      (ownerBot !== null &&
        (currentSessionId === ownerBot.bot.id || currentSessionId === ownerBot.session.id));

    out.push({
      key,
      kind,
      targetSessionId: session.id,
      botId: ownerBot?.bot.id ?? null,
      botSessionId: ownerBot?.session.id ?? null,
      botName: ownerBot?.bot.name ?? null,
      botAvatarUrl: ownerBot?.bot.avatarUrl ?? null,
      title: session.title?.trim() || '',
      createdAt,
      suppressedOnCurrentView,
    });
  }

  out.sort((a, b) => b.createdAt - a.createdAt || a.key.localeCompare(b.key));
  return out;
}

export interface GlobalNeedsYouToastViewProps {
  readonly item: GlobalNeedsYouItem;
  readonly extraCount?: number;
  readonly onOpen: (item: GlobalNeedsYouItem) => void;
  readonly onDismiss: () => void;
  readonly onHoverChange?: (hovered: boolean) => void;
}

/**
 * Pure presentation surface for the desktop top-left Needs-You floating toast,
 * matching the Bot Dynamic Island peek visual language.
 */
export function GlobalNeedsYouToastView({
  item,
  extraCount = 0,
  onOpen,
  onDismiss,
  onHoverChange,
}: GlobalNeedsYouToastViewProps) {
  const { t } = useTranslation();

  const statusLabel =
    item.kind === 'decision'
      ? t('bot.needsYouIsland.peekEyebrow', 'Needs your call')
      : item.kind === 'collab_request'
        ? t('bot.collab.toastEyebrow', 'Approval request')
        : item.kind === 'failed'
          ? t('bot.globalNeedsYouToast.failed', 'Needs attention')
          : t('bot.board.statusPermission', 'Waiting for you to approve a request');

  const eyebrow = item.botName ? `${item.botName} · ${statusLabel}` : statusLabel;
  const displayTitle = item.title || t('sessions.untitled', 'Untitled session');

  return (
    <div {...stylex.props(styles.anchorTopLeft)} data-global-needs-you-toast-anchor="">
      <div
        role="status"
        aria-live="polite"
        data-global-needs-you-toast={item.key}
        onMouseEnter={() => onHoverChange?.(true)}
        onMouseLeave={() => onHoverChange?.(false)}
        {...stylex.props(styles.toastShell)}
      >
        <button
          type="button"
          data-global-needs-you-toast-open=""
          aria-label={`${eyebrow}: ${displayTitle}`}
          onClick={() => onOpen(item)}
          {...stylex.props(styles.toastMainBtn)}
        >
          {item.botSessionId ? (
            <img
              src={item.botAvatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              width={32}
              height={32}
              draggable={false}
              {...stylex.props(styles.avatar, Boolean(item.botAvatarUrl) && styles.avatarCover)}
            />
          ) : (
            <span {...stylex.props(styles.iconCircle)} aria-hidden="true">
              <Hand size={15} />
            </span>
          )}
          <span {...stylex.props(styles.body)}>
            <span {...stylex.props(styles.eyebrow)}>
              <span {...stylex.props(styles.pulseDot)} aria-hidden="true" />
              <span {...stylex.props(styles.eyebrowText)}>{eyebrow}</span>
              {extraCount > 0 ? (
                <span {...stylex.props(styles.extraBadge)}>+{extraCount}</span>
              ) : null}
            </span>
            <span {...stylex.props(styles.title)}>{displayTitle}</span>
          </span>
          <span {...stylex.props(styles.actionChip)}>
            {t('bot.needsYouIsland.peekAction', 'View')}
          </span>
        </button>
        <button
          type="button"
          data-global-needs-you-toast-dismiss=""
          aria-label={t('common.dismiss', 'Dismiss')}
          title={t('common.dismiss', 'Dismiss')}
          onClick={onDismiss}
          {...stylex.props(styles.dismissBtn)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/**
 * Tracks newly arriving off-screen Needs-You items in the current workspace and
 * surfaces a single Dynamic Island–style toast in the top-left of the desktop
 * content pane without re-announcing historical pre-mount items.
 */
export function useGlobalNeedsYouToastController(options: {
  workspaceId: string | null;
  items: readonly GlobalNeedsYouItem[];
}) {
  const { workspaceId, items } = options;
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const seenKeysRef = useRef<Set<string> | null>(null);
  const seenWorkspaceRef = useRef<string | null>(null);

  useEffect(() => {
    if (seenWorkspaceRef.current !== workspaceId) {
      seenWorkspaceRef.current = workspaceId;
      seenKeysRef.current = null;
      setActiveKey(null);
      setHovered(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    const seen = seenKeysRef.current;
    if (seen === null) {
      seenKeysRef.current = new Set(items.map((item) => item.key));
      return;
    }
    let newestAnnounceable: string | null = null;
    for (const item of items) {
      if (!seen.has(item.key)) {
        seen.add(item.key);
        if (!item.suppressedOnCurrentView && newestAnnounceable === null) {
          newestAnnounceable = item.key;
        }
      }
    }
    if (newestAnnounceable) {
      setActiveKey(newestAnnounceable);
    }
  }, [items]);

  const visibleItems = useMemo(
    () => items.filter((item) => !item.suppressedOnCurrentView),
    [items]
  );

  const activeItem = useMemo(
    () => (activeKey ? (visibleItems.find((item) => item.key === activeKey) ?? null) : null),
    [activeKey, visibleItems]
  );

  useEffect(() => {
    if (!activeItem || hovered) return undefined;
    const timer = setTimeout(() => setActiveKey(null), GLOBAL_NEEDS_YOU_TOAST_MS);
    return () => clearTimeout(timer);
  }, [activeItem, hovered]);

  const dismiss = useCallback(() => {
    setActiveKey(null);
    setHovered(false);
  }, []);

  return {
    activeItem,
    extraCount: activeItem ? Math.max(0, visibleItems.length - 1) : 0,
    dismiss,
    setHovered,
  };
}

/** Connected workspace host mounted in the desktop content pane. */
export function GlobalNeedsYouToastHost() {
  const router = useRouter();
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { botWorkItemsByBotId, botRequestsByBotId } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();
  const { currentUserId } = useMySessionScope();
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);

  const currentSessionId = useMemo(() => extractActiveSessionIdFromPathname(pathname), [pathname]);

  const childSessionsByParent = useMemo(() => {
    const map = new Map<string, SessionMeta[]>();
    for (const session of allActiveSessions) {
      if (!session.parentSessionId) continue;
      const list = map.get(session.parentSessionId);
      if (list) list.push(session);
      else map.set(session.parentSessionId, [session]);
    }
    return map;
  }, [allActiveSessions]);

  const items = useMemo(
    () =>
      collectGlobalNeedsYouItems({
        sessions: allActiveSessions,
        bots,
        botWorkItemsByBotId,
        botRequestsByBotId,
        members,
        childSessionsByParent,
        currentUserId,
        liveSessionStatuses,
        sendStates,
        currentSessionId,
      }),
    [
      allActiveSessions,
      botRequestsByBotId,
      botWorkItemsByBotId,
      bots,
      childSessionsByParent,
      currentSessionId,
      currentUserId,
      liveSessionStatuses,
      members,
      sendStates,
    ]
  );

  const { activeItem, extraCount, dismiss, setHovered } = useGlobalNeedsYouToastController({
    workspaceId: workspaceId ?? null,
    items,
  });

  const handleOpen = useCallback(
    (item: GlobalNeedsYouItem) => {
      dismiss();
      if (!workspaceSlug) return;
      if (item.botId && item.botSessionId && item.targetSessionId === item.botSessionId) {
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId: item.botId },
        });
        return;
      }
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: item.targetSessionId },
      });
    },
    [dismiss, router, workspaceSlug]
  );

  if (!activeItem) return null;

  return (
    <GlobalNeedsYouToastView
      item={activeItem}
      extraCount={extraCount}
      onOpen={handleOpen}
      onDismiss={dismiss}
      onHoverChange={setHovered}
    />
  );
}
