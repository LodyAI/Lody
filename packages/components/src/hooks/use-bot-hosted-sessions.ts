import { isSharedTeamBot } from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useMemo, useRef } from 'react';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { resolveBotHostedSessions, type BotSessionHost } from '@/lib/bot-hosted-sessions';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

const NONE: ReadonlyMap<string, string> = new Map();

/**
 * Bot id by conversation id for every conversation that lives on a Bot's page
 * instead of in the Session list. Empty while Bot mode is off. The map keeps its
 * identity while its content is unchanged, so session lists do not rebuild.
 */
export function useBotHostedSessions(): ReadonlyMap<string, string> {
  const enabled = useAtomValue(botModeFeatureEnabledAtom);
  const sessions = useAtomValue(allSessionsIncludingArchivedAtom);
  const { primaryBot, specialistBots, sharedBots } = useWorkspaceBotsCatalog();
  const currentUserId = useWorkspaceLocalAccountId();

  const hosts = useMemo<BotSessionHost[]>(
    () => [
      ...(primaryBot
        ? [
            {
              botId: primaryBot.id,
              chatSessionId: primaryBot.activeSessionId,
              access: 'own-private' as const,
            },
          ]
        : []),
      ...specialistBots.map((bot) => ({
        botId: bot.id,
        chatSessionId: bot.activeSessionId,
        access: isSharedTeamBot(bot) ? ('own-team' as const) : ('own-private' as const),
      })),
      ...sharedBots.map((bot) => ({
        botId: bot.id,
        chatSessionId: bot.activeSessionId,
        access: 'shared-team' as const,
      })),
    ],
    [primaryBot, sharedBots, specialistBots]
  );
  const next = useMemo(
    () => (enabled ? resolveBotHostedSessions(sessions, hosts, currentUserId) : NONE),
    [currentUserId, enabled, hosts, sessions]
  );
  const stable = useRef(next);
  if (!sameEntries(stable.current, next)) stable.current = next;
  return stable.current;
}

function sameEntries(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [id, botId] of left) if (right.get(id) !== botId) return false;
  return true;
}
