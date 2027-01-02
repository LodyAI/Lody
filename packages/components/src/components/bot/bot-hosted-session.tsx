import * as stylex from '@stylexjs/stylex';
import type { BotId, SessionId, SessionMeta } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { ChevronLeft } from 'lucide-react';
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useBotHostedSessions } from '@/hooks/use-bot-hosted-sessions';
import { resolveBotAvatarUrl, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { BotSidebarAvatar } from './lody-bot-icon';

const HostBotContext = createContext<string | null>(null);

/** The Bot whose conversation fills the page, or null for an ordinary Session. */
export const useHostBotId = (): string | null => useContext(HostBotContext);

/** Opens a Bot child session directly in the main conversation pane (matching DevinBot). */
export function useOpenBotConversation(): (
  botId: string,
  sessionId: string,
  options?: { replace?: boolean }
) => void {
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  return useCallback(
    (_botId, sessionId, options) => {
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
        search: { full: true },
        replace: options?.replace,
      });
    },
    [router, workspaceSlug]
  );
}

/**
 * Provides the hosting Bot context to a child session view so the header shows
 * `<BotHostCrumb />` and the sidebar stays anchored on that Bot while the child
 * session opens full-width in the main pane.
 */
export function BotHostedSessionGate({
  sessionId,
  children,
}: {
  sessionId: string;
  full: boolean;
  children: ReactNode;
}) {
  const hostBotId = useBotHostedSessions().get(sessionId) ?? null;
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

/**
 * On a conversation the user started and later handed to a Bot: names that Bot
 * and leads to the same conversation on its page.
 */
export function BotFollowingButton({
  session,
}: {
  session: Pick<SessionMeta, 'id' | 'openedByBotId'>;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const enabled = useAtomValue(botModeFeatureEnabledAtom);
  const hosted = useBotHostedSessions().has(session.id);
  const { primaryBot, specialistBots, sharedBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const bot = [primaryBot, ...specialistBots, ...sharedBots].find(
    (candidate) => candidate && candidate.id === session.openedByBotId
  );
  if (!enabled || hosted || !bot || !workspaceSlug) return null;
  const label = t('bot.navigation.following', '{{name}} is following', { name: bot.name });
  return (
    <Button
      type="button"
      size="small"
      variant="ghost"
      title={label}
      data-bot-following={bot.id}
      onClick={() =>
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId: bot.id },
        })
      }
    >
      <BotSidebarAvatar avatarUrl={resolveBotAvatarUrl(bot, avatarsByBotId)} active />
      <span {...stylex.props(styles.following)}>{label}</span>
    </Button>
  );
}

const styles = stylex.create({
  following: {
    maxWidth: 200,
    marginInlineStart: space[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  name: {
    maxWidth: 140,
    marginInlineStart: space[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});
