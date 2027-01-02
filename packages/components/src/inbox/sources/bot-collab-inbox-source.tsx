import {
  canManageWorkspaceBot,
  resolveBotCollabRequestKind,
  toRequesterView,
  type BotCollabDecision,
  type BotCollabRequestDoc,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import {
  useCancelBotCollabRequest,
  useSendBotCollabAction,
} from '@/components/bot/bot-collab-actions';
import { useBotCollabDismissed } from '@/components/bot/bot-collab-dismissed';
import {
  collabRecipientName,
  collabSenderName,
  formatCollabOutcomeCopy,
} from '@/components/bot/bot-collab-presentation';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import {
  resolveBotAvatarUrl,
  useAllWorkspaceBotCollabRequests,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useInboxActions, useRegisterInboxSource } from '../inbox-context';
import type { InboxAction, InboxItem } from '../types';
import { extractActiveSessionIdFromPathname, firstMarkdownLine } from './shared';

const LazyCollabIncomingDetailView = lazy(() =>
  import('./collab-inbox-detail-view').then((m) => ({ default: m.CollabIncomingDetailView }))
);

const LazyCollabOutcomeDetailView = lazy(() =>
  import('./collab-inbox-detail-view').then((m) => ({ default: m.CollabOutcomeDetailView }))
);

/**
 * Returns the timestamp through which settled outgoing cross-member Bot
 * collaboration outcomes are considered read on the user's Primary Bot.
 *
 * Uses `max(lastReadAt, createdAt)` so starting a fresh empty Primary Bot
 * conversation (whose `lastReadAt` may be unset until a message arrives) never
 * re-surfaces older settled collaboration messages as unread, and returns `null`
 * while the active Primary Bot session metadata is absent so hydrated requests
 * do not flash as unread during transitions.
 */
export function resolvePrimaryBotCollabReadWatermark(
  primaryBotSession: Pick<SessionMeta, 'lastReadAt' | 'createdAt'> | null | undefined
): number | null {
  if (!primaryBotSession) return null;
  const lastReadAt =
    typeof primaryBotSession.lastReadAt === 'number' &&
    Number.isFinite(primaryBotSession.lastReadAt)
      ? primaryBotSession.lastReadAt
      : 0;
  const parsedCreatedAt = primaryBotSession.createdAt ? Date.parse(primaryBotSession.createdAt) : 0;
  const createdAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : 0;
  return Math.max(lastReadAt, createdAt);
}

export interface SettledCollabOutcomeInput {
  readonly id: string;
  readonly kind?: BotCollabRequestDoc['kind'];
  readonly status: 'completed' | 'rejected' | 'failed';
  readonly replyText?: string;
  readonly completedAt?: number;
  readonly updatedAt: number;
  readonly createdAt: number;
}

/**
 * Decides whether a settled outgoing cross-member Bot collaboration request
 * should surface as an unread Inbox action item for the requester.
 */
export function isSettledCollabOutcomeUnread(input: {
  readonly req: SettledCollabOutcomeInput;
  readonly readWatermark: number | null;
  readonly dismissedCollabIds: ReadonlySet<string>;
}): boolean {
  const { req, readWatermark, dismissedCollabIds } = input;
  if (
    resolveBotCollabRequestKind(req) === 'notify' &&
    req.status === 'completed' &&
    !req.replyText
  ) {
    return false;
  }
  if (dismissedCollabIds.has(req.id)) return false;
  const settledAt = req.completedAt ?? req.updatedAt ?? req.createdAt;
  return readWatermark !== null && settledAt > readWatermark;
}

/**
 * Workspace-level Inbox source for cross-member Bot `@` collaboration requests:
 * 1. Incoming requests waiting on the owner's approval or draft confirmation
 *    (`urgency: 'action'`, with one-click Approve / Draft / Decline inline).
 * 2. Outgoing requests initiated from the user's Primary Bot:
 *    - In-flight (`pending` / `running`): `urgency: 'notice'` with live status
 *      and optional Cancel action so the requester can track progress in Inbox.
 *    - Unread settled outcomes (`completed` / `rejected` / `failed` after the
 *      Primary Bot's `lastReadAt`): `urgency: 'action'` so off-screen replies or
 *      declines surface immediately in the global Dynamic Island.
 */
export function BotCollabInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const botRequestsByBotId = useAllWorkspaceBotCollabRequests(true);
  const { allBots, bots, primaryBot, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { dismissedIds: dismissedCollabIds } = useBotCollabDismissed(primaryBot?.id);
  const { members } = useWorkspaceMembers();
  const { currentUserId } = useMySessionScope();
  const { focusItem } = useInboxActions();
  const { markSessionRead } = useSessionActions();

  const currentRouteTarget = useMemo(
    () => extractActiveSessionIdFromPathname(pathname),
    [pathname]
  );

  const sendBotAction = useSendBotCollabAction();
  const { cancelRequest, canCancel } = useCancelBotCollabRequest();

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug || !botRequestsByBotId) return [];

    const allBotsById = new Map<string, WorkspaceBot>();
    for (const bot of allBots) {
      allBotsById.set(bot.id, bot);
    }

    const ownedBotsById = new Map<string, WorkspaceBot>();
    for (const bot of bots) {
      if (canManageWorkspaceBot(bot, currentUserId)) {
        ownedBotsById.set(bot.id, bot);
      }
    }

    const primaryBotSession = primaryBot
      ? (allActiveSessions.find((session) => session.id === primaryBot.activeSessionId) ?? null)
      : null;
    const primaryBotReadWatermark = resolvePrimaryBotCollabReadWatermark(primaryBotSession);
    const isViewingPrimaryBot = Boolean(
      primaryBot &&
      (currentRouteTarget === primaryBot.id || currentRouteTarget === primaryBot.activeSessionId)
    );
    const openPrimaryBot = primaryBot
      ? () => {
          void router.navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: workspaceSlug, botId: primaryBot.id },
          });
        }
      : undefined;

    const out: InboxItem[] = [];

    for (const [toBotId, reqMap] of Object.entries(botRequestsByBotId)) {
      const ownedBot = ownedBotsById.get(toBotId);
      const targetBot = allBotsById.get(toBotId);

      for (const row of Object.values(reqMap)) {
        // 1. Incoming requests waiting on this owner's decision or draft confirmation.
        if (ownedBot && row.toOwnerUserId === currentUserId) {
          const req = row;
          if (req.status === 'pending' || req.status === 'draft_ready') {
            const senderLabel = collabSenderName(members, req);
            const decide = async (decision: BotCollabDecision) => {
              await sendBotAction(ownedBot, req.id, decision);
            };
            const isViewingBot =
              currentRouteTarget === ownedBot.id || currentRouteTarget === ownedBot.activeSessionId;

            const openBot = () => {
              void router.navigate({
                to: '/$workspaceName/bots/$botId',
                params: { workspaceName: workspaceSlug, botId: ownedBot.id },
              });
            };

            const itemId = `bot-collab:${req.id}:${req.status}`;
            const isNotify = resolveBotCollabRequestKind(req) === 'notify';
            const actions: InboxAction[] =
              req.status === 'pending' && isNotify
                ? [
                    {
                      id: 'acknowledge',
                      label: t('bot.collab.acknowledgeAction', 'Got it'),
                      tone: 'primary',
                      onExecute: () => decide({ kind: 'acknowledge' }),
                    },
                    {
                      id: 'reply',
                      label: t('bot.collab.replyAction', 'Reply'),
                      tone: 'ghost',
                      onExecute: () => focusItem(itemId),
                    },
                  ]
                : req.status === 'pending'
                  ? [
                      {
                        id: 'approve',
                        label: t('bot.collab.approveAndReplyAction', 'Allow'),
                        tone: 'primary',
                        onExecute: () => decide({ kind: 'approve', reviewBeforeSend: false }),
                      },
                      {
                        id: 'draft',
                        label: t('bot.collab.draftFirstAction', 'Draft first'),
                        tone: 'secondary',
                        onExecute: () => decide({ kind: 'approve', reviewBeforeSend: true }),
                      },
                      {
                        id: 'decline',
                        label: t('bot.collab.declineAction', 'Decline'),
                        tone: 'ghost',
                        onExecute: () => decide({ kind: 'reject' }),
                      },
                    ]
                  : [
                      {
                        id: 'review-draft',
                        label: t('inbox.collab.reviewDraft', 'Review draft'),
                        tone: 'primary',
                        onExecute: () => focusItem(itemId),
                      },
                      {
                        id: 'discard-draft',
                        label: t('bot.collab.discardDraftAction', 'Discard & decline'),
                        tone: 'ghost',
                        onExecute: () => decide({ kind: 'cancel_draft' }),
                      },
                    ];

            const statusEyebrow =
              req.status === 'draft_ready'
                ? t('inbox.collab.draftReadyEyebrow', 'Draft ready')
                : isNotify
                  ? t('bot.collab.notifyEyebrow', 'Notice')
                  : t('bot.collab.toastEyebrow', 'Request');

            const ownedBotAvatar = resolveBotAvatarUrl(ownedBot, avatarsByBotId);
            out.push({
              id: itemId,
              sourceId: 'bot:collab',
              category: 'collab',
              urgency: 'action',
              eyebrow: `${ownedBot.name} · ${statusEyebrow}`,
              title: `${senderLabel}: ${req.prompt}`,
              timestamp: req.updatedAt || req.createdAt,
              visual: {
                kind: 'avatar',
                src: ownedBotAvatar || coordinatorIdleAvatarUrl,
                cover: Boolean(ownedBotAvatar),
              },
              isCurrentContext: isViewingBot,
              suppressedFromPeek: isViewingBot,
              actions,
              onOpen: openBot,
              ...(workspaceId
                ? {
                    renderDetail: () => (
                      <Suspense fallback={null}>
                        <LazyCollabIncomingDetailView
                          bot={ownedBot}
                          request={req}
                          requesterName={senderLabel}
                        />
                      </Suspense>
                    ),
                  }
                : {}),
            });
          }
          continue;
        }

        // 2. Outgoing requests initiated by the current user from their Primary Bot.
        if (row.fromUserId !== currentUserId) continue;
        const req = toRequesterView(row);
        if (req.status === 'cancelled') continue;

        const targetOwnerName = collabRecipientName(members, req, targetBot?.name);
        const customTargetAvatar = resolveBotAvatarUrl(targetBot, avatarsByBotId);
        const avatarUrl = customTargetAvatar || coordinatorIdleAvatarUrl;
        const visual = {
          kind: 'avatar' as const,
          src: avatarUrl,
          cover: Boolean(customTargetAvatar),
        };

        if (req.status === 'pending' || req.status === 'running') {
          if (dismissedCollabIds.has(req.id)) continue;
          const isNotify = resolveBotCollabRequestKind(req) === 'notify';
          const statusLabel =
            req.status === 'pending'
              ? isNotify
                ? t('bot.collab.statusNotifyPending', 'Sent')
                : t('bot.collab.statusPending', 'Pending')
              : t('bot.collab.statusRunning', 'In progress');
          const actions: InboxAction[] =
            req.status === 'pending' && canCancel
              ? [
                  {
                    id: 'cancel',
                    label: t('bot.collab.cancelAction', 'Cancel'),
                    tone: 'ghost',
                    onExecute: () => cancelRequest(req),
                  },
                ]
              : [];

          out.push({
            id: `bot-collab-out:${req.id}:${req.status}`,
            sourceId: 'bot:collab',
            category: 'collab',
            urgency: 'notice',
            eyebrow: `${targetOwnerName} · ${statusLabel}`,
            title: req.prompt,
            badge:
              req.status === 'pending'
                ? isNotify
                  ? t('bot.collab.badgeNotifyPending', 'Sent')
                  : t('bot.collab.badgePending', 'Pending')
                : t('bot.collab.badgeRunning', 'Processing'),
            timestamp: req.updatedAt || req.createdAt,
            visual,
            isCurrentContext: isViewingPrimaryBot,
            actions: actions.length > 0 ? actions : undefined,
            onOpen: openPrimaryBot,
          });
          continue;
        }

        if (
          !isSettledCollabOutcomeUnread({
            req,
            readWatermark: primaryBotReadWatermark,
            dismissedCollabIds,
          })
        ) {
          continue;
        }
        const settledAt = req.completedAt ?? req.updatedAt ?? req.createdAt;

        const statusLabel =
          req.status === 'completed'
            ? t('bot.collab.statusCompleted', 'Replied')
            : req.status === 'rejected'
              ? t('bot.collab.statusRejected', 'Declined')
              : t('bot.collab.statusFailed', 'Failed');
        const outcomeTitle =
          req.status === 'completed'
            ? firstMarkdownLine(req.replyText ?? '', 120) || (req.replyText ?? '').trim()
            : (formatCollabOutcomeCopy(req, {
                isIncoming: false,
                targetName: targetOwnerName,
                t,
              }) ?? '');

        const markOutcomeRead = primaryBotSession
          ? () => markSessionRead(primaryBotSession.id, settledAt)
          : undefined;

        out.push({
          id: `bot-collab-out:${req.id}:${req.status}`,
          sourceId: 'bot:collab',
          category: 'collab',
          urgency: 'action',
          eyebrow: `${targetOwnerName} · ${statusLabel}`,
          title: outcomeTitle,
          subtitle: req.prompt,
          timestamp: settledAt,
          visual,
          isCurrentContext: isViewingPrimaryBot,
          suppressedFromPeek: isViewingPrimaryBot,
          actions: markOutcomeRead
            ? [
                {
                  id: 'mark-read',
                  label: t('inbox.session.markRead', 'Mark read'),
                  tone: 'ghost',
                  onExecute: markOutcomeRead,
                },
              ]
            : undefined,
          onOpen: openPrimaryBot,
          renderDetail: ({ backToList }) => (
            <Suspense fallback={null}>
              <LazyCollabOutcomeDetailView
                request={req}
                targetOwnerName={targetOwnerName}
                onMarkRead={
                  markOutcomeRead
                    ? async () => {
                        await markOutcomeRead();
                        backToList();
                      }
                    : undefined
                }
              />
            </Suspense>
          ),
        });
      }
    }

    return out;
  }, [
    allActiveSessions,
    allBots,
    avatarsByBotId,
    botRequestsByBotId,
    bots,
    canCancel,
    cancelRequest,
    currentRouteTarget,
    currentUserId,
    dismissedCollabIds,
    focusItem,
    markSessionRead,
    members,
    primaryBot,
    router,
    sendBotAction,
    t,
    workspaceId,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:collab', items, { ready: metaReady });
  return null;
}
