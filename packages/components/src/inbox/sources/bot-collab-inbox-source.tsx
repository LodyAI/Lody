import {
  canManageWorkspaceBot,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type SessionBotRequestsResponse,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { resolveWorkspaceMemberDisplayName } from '@/components/bot/bot-collab-request-send';
import { extractActiveSessionIdFromPathname } from '@/components/bot/global-needs-you-toast';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxAction, InboxItem } from '../types';

const firstLineSnippet = (raw: string, maxChars = 120): string => {
  const first =
    raw
      .split('\n')
      .map((line) => line.replace(/[*_`#>]/g, '').trim())
      .find(Boolean) ?? raw.trim();
  return first.length > maxChars ? `${first.slice(0, maxChars).trimEnd()}…` : first;
};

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
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { botRequestsByBotId } = useWorkspaceCatalog();
  const { allBots, bots, primaryBot } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();
  const { currentUserId } = useMySessionScope();

  const currentRouteTarget = useMemo(
    () => extractActiveSessionIdFromPathname(pathname),
    [pathname]
  );

  const sendCollabAction = useCallback(
    async (bot: WorkspaceBot, action: BotCollabRequestAction) => {
      if (!workspaceId) return;
      const res = await sendLocalSessionControl({
        type: 'session/bot-requests',
        machineId: bot.machineId,
        workspaceId,
        sessionId: bot.activeSessionId,
        action,
      });
      if (!res.ok) {
        toast.error(t('bot.collab.actionFailed', 'Action failed'), {
          description: res.error,
        });
        return;
      }
      const reply = res.responses.find(
        (item): item is SessionBotRequestsResponse => item.type === 'session/bot-requests_response'
      );
      if (!reply?.ok) {
        toast.error(t('bot.collab.actionFailed', 'Action failed'), {
          description: reply?.error,
        });
      }
    },
    [t, workspaceId]
  );

  const cancelOutgoingRequest = useCallback(
    async (req: BotCollabRequestDoc) => {
      if (!runtime || req.status !== 'pending') return;
      try {
        const now = Date.now();
        await writeWorkspaceBotCollabRequest(runtime, {
          ...req,
          status: 'cancelled',
          completedAt: now,
          updatedAt: now,
        });
      } catch (error) {
        toast.error(
          t('bot.collab.cancelFailed', 'Failed to cancel request'),
          error instanceof Error ? { description: error.message } : undefined
        );
      }
    },
    [runtime, t]
  );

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
    const primaryBotLastReadAt =
      typeof primaryBotSession?.lastReadAt === 'number' ? primaryBotSession.lastReadAt : 0;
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

      for (const req of Object.values(reqMap)) {
        // 1. Incoming requests waiting on this owner's decision or draft confirmation.
        if (ownedBot && req.toOwnerUserId === currentUserId) {
          if (req.status === 'pending' || req.status === 'draft_ready') {
            const senderLabel =
              resolveWorkspaceMemberDisplayName(members, req.fromUserId) ||
              req.fromUserName?.trim() ||
              req.fromUserId;
            const isViewingBot =
              currentRouteTarget === ownedBot.id || currentRouteTarget === ownedBot.activeSessionId;

            const openBot = () => {
              void router.navigate({
                to: '/$workspaceName/bots/$botId',
                params: { workspaceName: workspaceSlug, botId: ownedBot.id },
              });
            };

            const actions: InboxAction[] =
              req.status === 'pending'
                ? [
                    {
                      id: 'approve',
                      label: t('bot.collab.approveAndReplyAction', 'Approve & reply'),
                      tone: 'primary',
                      onExecute: () =>
                        sendCollabAction(ownedBot, {
                          kind: 'approve',
                          toBotId: ownedBot.id,
                          requestId: req.id,
                          reviewBeforeSend: false,
                        }),
                    },
                    {
                      id: 'draft',
                      label: t('bot.collab.draftFirstAction', 'Draft for me first'),
                      tone: 'secondary',
                      onExecute: () =>
                        sendCollabAction(ownedBot, {
                          kind: 'approve',
                          toBotId: ownedBot.id,
                          requestId: req.id,
                          reviewBeforeSend: true,
                        }),
                    },
                    {
                      id: 'decline',
                      label: t('bot.collab.declineAction', 'Decline'),
                      tone: 'ghost',
                      onExecute: () =>
                        sendCollabAction(ownedBot, {
                          kind: 'reject',
                          toBotId: ownedBot.id,
                          requestId: req.id,
                        }),
                    },
                  ]
                : [
                    {
                      id: 'review-draft',
                      label: t('inbox.collab.reviewDraft', 'Review draft'),
                      tone: 'primary',
                      onExecute: openBot,
                    },
                    {
                      id: 'discard-draft',
                      label: t('bot.collab.discardDraftAction', 'Discard & decline'),
                      tone: 'ghost',
                      onExecute: () =>
                        sendCollabAction(ownedBot, {
                          kind: 'cancel_draft',
                          toBotId: ownedBot.id,
                          requestId: req.id,
                        }),
                    },
                  ];

            const statusEyebrow =
              req.status === 'draft_ready'
                ? t('inbox.collab.draftReadyEyebrow', 'Draft ready')
                : t('bot.collab.toastEyebrow', 'Approval request');

            out.push({
              id: `bot-collab:${req.id}:${req.status}`,
              sourceId: 'bot:collab',
              category: 'collab',
              urgency: 'action',
              eyebrow: `${ownedBot.name} · ${statusEyebrow}`,
              title: `${senderLabel}: ${req.prompt}`,
              subtitle: t('bot.collab.singleUseLabel', 'One-time approval'),
              timestamp: req.updatedAt || req.createdAt,
              visual: {
                kind: 'avatar',
                src: ownedBot.avatarUrl || coordinatorIdleAvatarUrl,
                cover: Boolean(ownedBot.avatarUrl),
              },
              isCurrentContext: isViewingBot,
              suppressedFromPeek: isViewingBot,
              actions,
              onOpen: openBot,
            });
          }
          continue;
        }

        // 2. Outgoing requests initiated by the current user from their Primary Bot.
        if (req.fromUserId !== currentUserId) continue;
        // Never leak owner-private `draft_ready` to the requester.
        const visibleStatus = req.status === 'draft_ready' ? 'running' : req.status;
        if (visibleStatus === 'cancelled') continue;

        const targetOwnerName =
          resolveWorkspaceMemberDisplayName(members, req.toOwnerUserId) ||
          req.toOwnerName?.trim() ||
          targetBot?.name ||
          req.toBotName;
        const avatarUrl = targetBot?.avatarUrl || coordinatorIdleAvatarUrl;
        const visual = {
          kind: 'avatar' as const,
          src: avatarUrl,
          cover: Boolean(targetBot?.avatarUrl),
        };

        if (visibleStatus === 'pending' || visibleStatus === 'running') {
          const statusLabel =
            visibleStatus === 'pending'
              ? t('bot.collab.statusPending', 'Waiting for approval')
              : t('bot.collab.statusRunning', 'Approved · Processing');
          const actions: InboxAction[] =
            visibleStatus === 'pending' && runtime
              ? [
                  {
                    id: 'cancel',
                    label: t('bot.collab.cancelAction', 'Cancel'),
                    tone: 'ghost',
                    onExecute: () => cancelOutgoingRequest(req),
                  },
                ]
              : [];

          out.push({
            id: `bot-collab-out:${req.id}:${visibleStatus}`,
            sourceId: 'bot:collab',
            category: 'collab',
            urgency: 'notice',
            eyebrow: `${targetOwnerName} · ${statusLabel}`,
            title: req.prompt,
            badge:
              visibleStatus === 'pending'
                ? t('bot.collab.badgePending', 'Pending')
                : t('bot.collab.badgeRunning', 'Processing'),
            timestamp: req.updatedAt || req.createdAt,
            visual,
            isCurrentContext: isViewingPrimaryBot,
            actions: actions.length > 0 ? actions : undefined,
            onOpen: openPrimaryBot,
          });
          continue;
        }

        // Unread settled outcomes (completed / rejected / failed) alert the user
        // until they read their Primary Bot conversation.
        const settledAt = req.completedAt ?? req.updatedAt ?? req.createdAt;
        if (settledAt <= primaryBotLastReadAt) continue;

        const statusLabel =
          visibleStatus === 'completed'
            ? t('bot.collab.statusCompleted', 'Replied')
            : visibleStatus === 'rejected'
              ? t('bot.collab.statusRejected', 'Declined')
              : t('bot.collab.statusFailed', 'Failed');
        const outcomeTitle =
          visibleStatus === 'completed' && req.replyText
            ? firstLineSnippet(req.replyText)
            : visibleStatus === 'rejected'
              ? req.rejectionReason
                ? t('bot.collab.rejectedWithReason', '{{name}} declined: {{reason}}', {
                    name: targetOwnerName,
                    reason: req.rejectionReason,
                  })
                : t(
                    'bot.collab.rejectedDefault',
                    '{{name}} declined this request. Their assistant did not run or read any private data.',
                    { name: targetOwnerName }
                  )
              : req.error || t('bot.collab.failedDefault', 'The request could not be completed.');

        out.push({
          id: `bot-collab-out:${req.id}:${visibleStatus}`,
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
          onOpen: openPrimaryBot,
        });
      }
    }

    return out;
  }, [
    allActiveSessions,
    allBots,
    botRequestsByBotId,
    bots,
    cancelOutgoingRequest,
    currentRouteTarget,
    currentUserId,
    members,
    primaryBot,
    router,
    runtime,
    sendCollabAction,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:collab', items, { ready: metaReady });
  return null;
}
