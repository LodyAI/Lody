import {
  canManageWorkspaceBot,
  type BotCollabRequestAction,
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
import { resolveWorkspaceMemberDisplayName } from '@/components/bot/bot-collab-request-send';
import { extractActiveSessionIdFromPathname } from '@/components/bot/global-needs-you-toast';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxAction, InboxItem } from '../types';

/**
 * Workspace-level Inbox source for incoming cross-member Bot `@` approval
 * requests. Supports one-click Approve & reply, Draft for review, or Decline
 * directly inside the Global Inbox without switching pages.
 */
export function BotCollabInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { botRequestsByBotId } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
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

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug || !botRequestsByBotId) return [];

    const ownedBotsById = new Map<string, WorkspaceBot>();
    for (const bot of bots) {
      if (canManageWorkspaceBot(bot, currentUserId)) {
        ownedBotsById.set(bot.id, bot);
      }
    }

    const out: InboxItem[] = [];
    for (const [toBotId, reqMap] of Object.entries(botRequestsByBotId)) {
      const bot = ownedBotsById.get(toBotId);
      if (!bot) continue;

      for (const req of Object.values(reqMap)) {
        if (req.toOwnerUserId !== currentUserId) continue;
        if (req.status !== 'pending' && req.status !== 'draft_ready') continue;

        const senderLabel =
          resolveWorkspaceMemberDisplayName(members, req.fromUserId) ||
          req.fromUserName?.trim() ||
          req.fromUserId;
        const isViewingBot =
          currentRouteTarget === bot.id || currentRouteTarget === bot.activeSessionId;

        const openBot = () => {
          void router.navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: workspaceSlug, botId: bot.id },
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
                    sendCollabAction(bot, {
                      kind: 'approve',
                      toBotId: bot.id,
                      requestId: req.id,
                      reviewBeforeSend: false,
                    }),
                },
                {
                  id: 'draft',
                  label: t('bot.collab.draftFirstAction', 'Draft for me first'),
                  tone: 'secondary',
                  onExecute: () =>
                    sendCollabAction(bot, {
                      kind: 'approve',
                      toBotId: bot.id,
                      requestId: req.id,
                      reviewBeforeSend: true,
                    }),
                },
                {
                  id: 'decline',
                  label: t('bot.collab.declineAction', 'Decline'),
                  tone: 'ghost',
                  onExecute: () =>
                    sendCollabAction(bot, {
                      kind: 'reject',
                      toBotId: bot.id,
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
                    sendCollabAction(bot, {
                      kind: 'cancel_draft',
                      toBotId: bot.id,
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
          eyebrow: `${bot.name} · ${statusEyebrow}`,
          title: `${senderLabel}: ${req.prompt}`,
          subtitle: t('bot.collab.singleUseLabel', 'One-time approval'),
          timestamp: req.updatedAt || req.createdAt,
          visual: {
            kind: 'avatar',
            src: bot.avatarUrl || coordinatorIdleAvatarUrl,
            cover: Boolean(bot.avatarUrl),
          },
          isCurrentContext: isViewingBot,
          suppressedFromPeek: isViewingBot,
          actions,
          onOpen: openBot,
        });
      }
    }

    return out;
  }, [
    botRequestsByBotId,
    bots,
    currentRouteTarget,
    currentUserId,
    members,
    router,
    sendCollabAction,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:collab', items, { ready: metaReady });
  return null;
}
