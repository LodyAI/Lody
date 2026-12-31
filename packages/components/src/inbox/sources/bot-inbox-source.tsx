import type { BotAvatarRow, BotInboxCardDoc, WorkspaceBot } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { currentWorkspaceIdAtom } from '@/atoms';
import { resolveBotAvatarUrl, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';
import { firstMarkdownLine, useWorkspaceBotSessionIndex } from './shared';

const LazyBotInboxDetailView = lazy(() =>
  import('./bot-inbox-detail-view').then((m) => ({ default: m.BotInboxDetailView }))
);

export function projectBotInboxCards(args: {
  cards: Readonly<Record<string, BotInboxCardDoc>>;
  bots: readonly WorkspaceBot[];
  avatarsByBotId: Readonly<Record<string, BotAvatarRow>>;
  currentRouteTarget: string | null;
  workspaceSlug: string;
  translate: (key: string, fallback: string) => string;
  openBot: (botId: string) => void;
  openDetail: (card: BotInboxCardDoc, bot: WorkspaceBot | undefined) => InboxItem['renderDetail'];
  dismiss: (card: BotInboxCardDoc) => void;
  unsnooze?: (card: BotInboxCardDoc) => void;
}): InboxItem[] {
  const botsById = new Map<string, WorkspaceBot>(args.bots.map((bot) => [bot.id as string, bot]));
  const out: InboxItem[] = [];
  for (const card of Object.values(args.cards)) {
    if (card.status !== 'active' && card.status !== 'snoozed') continue;
    const isSnoozed = card.status === 'snoozed';
    const bot = botsById.get(card.botId);
    const customAvatar = resolveBotAvatarUrl(bot, args.avatarsByBotId);
    const isCurrent =
      args.currentRouteTarget === card.botId || args.currentRouteTarget === card.sourceSessionId;
    const lowNotice = isSnoozed || (card.urgency === 'low' && !card.isBlocking);
    const subtitle = firstMarkdownLine(card.summary ?? card.details ?? '', 120);
    const snoozeBadge = isSnoozed
      ? card.automaticallyHeld
        ? args.translate('inbox.bot.onHoldBadge', 'On hold')
        : args.translate('inbox.bot.snoozedBadge', 'Snoozed')
      : undefined;
    const collabRequestId = card.subjectRef?.startsWith('collab_request:')
      ? card.subjectRef.slice('collab_request:'.length).trim()
      : '';
    out.push({
      id: `bot-inbox:${card.id}`,
      sourceId: 'bot:inbox',
      category: 'bot',
      urgency: lowNotice ? 'notice' : 'action',
      dedupeKey: collabRequestId ? `bot-collab:${collabRequestId}` : `bot-inbox:${card.id}`,
      priority: isSnoozed ? card.priority - 500 : card.priority + (card.isBlocking ? 1000 : 0),
      eyebrow: isSnoozed
        ? (bot?.name ?? card.botId)
        : `${bot?.name ?? card.botId} · ${args.translate('bot.needsYouIsland.peekEyebrow', 'Needs your call')}`,
      title: card.title,
      ...(subtitle ? { subtitle } : {}),
      ...(snoozeBadge ? { badge: snoozeBadge } : {}),
      timestamp: card.engagedAt || card.updatedAt || card.createdAt,
      visual: {
        kind: 'avatar',
        src: customAvatar || coordinatorIdleAvatarUrl,
        cover: Boolean(customAvatar),
      },
      isCurrentContext: isCurrent,
      suppressedFromPeek: isCurrent || isSnoozed,
      openLabel: args.translate('inbox.openConversation', 'Open conversation'),
      onOpen: bot ? () => args.openBot(bot.id) : undefined,
      onDismiss: () => args.dismiss(card),
      ...(isSnoozed && args.unsnooze
        ? {
            actions: [
              {
                id: 'unsnooze',
                label: args.translate('inbox.bot.unsnooze', 'Unsnooze'),
                tone: 'secondary' as const,
                onExecute: () => args.unsnooze!(card),
              },
            ],
          }
        : {}),
      detailEyebrow: bot?.name ?? card.botId,
      detailTitle: card.title,
      renderDetail: args.openDetail(card, bot),
    });
  }
  return out;
}

export function BotInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const { cards, loaded } = useBotInboxCards({ enabled: true });
  const { allBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { currentRouteTarget, sessionsById, workspaceSlug } = useWorkspaceBotSessionIndex();

  const items = useMemo<InboxItem[]>(() => {
    if (!workspaceSlug) return [];
    return projectBotInboxCards({
      cards,
      bots: allBots.filter((bot) => !bot.isArchived),
      avatarsByBotId,
      currentRouteTarget,
      workspaceSlug,
      translate: (key, fallback) => t(key as never, fallback),
      openBot: (botId) => {
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId },
        });
      },
      dismiss: (card) => {
        if (!workspaceId) return;
        const machineId = sessionsById.get(card.sourceSessionId)?.machineId;
        if (!machineId) return;
        void sendBotInboxAction({
          machineId,
          workspaceId,
          sessionId: card.sourceSessionId as never,
          action: { kind: 'dismiss', cardId: card.id },
        });
      },
      unsnooze: (card) => {
        if (!workspaceId) return;
        const machineId = sessionsById.get(card.sourceSessionId)?.machineId;
        if (!machineId) return;
        void sendBotInboxAction({
          machineId,
          workspaceId,
          sessionId: card.sourceSessionId as never,
          action: { kind: 'unsnooze', cardId: card.id },
        });
      },
      openDetail:
        (card, bot) =>
        ({ backToList, close }) => {
          const machineId = sessionsById.get(card.sourceSessionId)?.machineId;
          if (!machineId || !workspaceId) return null;
          return (
            <Suspense fallback={null}>
              <LazyBotInboxDetailView
                card={card}
                workspaceId={workspaceId}
                machineId={machineId}
                onOpenBot={() => {
                  if (bot) {
                    void router.navigate({
                      to: '/$workspaceName/bots/$botId',
                      params: { workspaceName: workspaceSlug, botId: bot.id },
                    });
                  }
                  close();
                }}
                onDone={backToList}
              />
            </Suspense>
          );
        },
    });
  }, [
    allBots,
    avatarsByBotId,
    cards,
    currentRouteTarget,
    router,
    sessionsById,
    t,
    workspaceId,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:inbox', items, { ready: loaded });
  return null;
}
