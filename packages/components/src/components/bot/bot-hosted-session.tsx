import * as stylex from '@stylexjs/stylex';
import type { BotId, SessionId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { ChevronLeft } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useBotHostedSessions } from '@/hooks/use-bot-hosted-sessions';
import { resolveBotAvatarUrl, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { isSessionWindow } from '@/lib/desktop-window';
import {
  botSidePanelKey,
  openBotPanelSession,
  updateBotSidePanelAtom,
} from './bot-side-panel-state';
import { BotSidebarAvatar } from './lody-bot-icon';

const HostBotContext = createContext<string | null>(null);

/** The Bot whose conversation fills the page, or null for an ordinary Session. */
export const useHostBotId = (): string | null => useContext(HostBotContext);

/**
 * One rule for every link to a conversation a Bot hosts (search, notes, Inbox,
 * notifications, pasted URLs): it opens beside its Bot. Only an explicit request
 * for the full conversation, or a target the side panel cannot show, stays here.
 */
export function BotHostedSessionGate({
  sessionId,
  full,
  children,
}: {
  sessionId: string;
  full: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const hostBotId = useBotHostedSessions().get(sessionId) ?? null;
  const updatePanel = useSetAtom(updateBotSidePanelAtom);
  // Moving between a conversation's own tabs may drop the search param.
  const fullSessionRef = useRef<string | null>(null);
  if (full) fullSessionRef.current = sessionId;
  const staysFull = fullSessionRef.current === sessionId || isSessionWindow();
  const target = !staysFull && hostBotId && workspaceId && workspaceSlug ? hostBotId : null;

  useEffect(() => {
    if (!target || !workspaceId || !workspaceSlug) return;
    updatePanel({
      key: botSidePanelKey(workspaceId, target),
      // The Bot page fills in its conversation when it opens.
      conversationId: '',
      update: (state) => openBotPanelSession(state, sessionId as SessionId),
    });
    void router.navigate({
      to: '/$workspaceName/bots/$botId',
      params: { workspaceName: workspaceSlug, botId: target },
      replace: true,
    });
  }, [router, sessionId, target, updatePanel, workspaceId, workspaceSlug]);

  if (target) return null;
  return <HostBotContext.Provider value={hostBotId}>{children}</HostBotContext.Provider>;
}

/** Leads from a full conversation back to the Bot it belongs to. */
export function BotHostCrumb({ botId }: { botId: string }) {
  const { t } = useTranslation();
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { allBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const bot = allBots.find((candidate) => candidate.id === (botId as BotId));
  if (!bot || !workspaceSlug) return null;
  const label = t('bot.navigation.backToBot', 'Back to {{name}}', { name: bot.name });
  return (
    <Button
      type="button"
      size="small"
      variant="ghost"
      title={label}
      aria-label={label}
      data-bot-host-crumb={bot.id}
      onClick={() =>
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId: bot.id },
        })
      }
    >
      <ChevronLeft size={14} aria-hidden="true" />
      <BotSidebarAvatar avatarUrl={resolveBotAvatarUrl(bot, avatarsByBotId)} active />
      <span {...stylex.props(styles.name)}>{bot.name}</span>
    </Button>
  );
}

const styles = stylex.create({
  name: {
    maxWidth: 140,
    marginInlineStart: space[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});
