import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  readSessionBotContextKind,
  readSessionBotId,
  type BotConnectionDoc,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { SessionRowStatusIndicator } from '@/components/sidebar-row-shared';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { BotTaskBoardList, BotTaskBoardListRow } from './bot-task-board-row';
import { ConnectorBrandLogo } from './connector-brand-logo';

/**
 * A Bot's conversations with people in chat channels, freshest first. Read from
 * session metadata, not from the machine's connector state, so they stay
 * reachable while that machine is offline or after a channel was disconnected.
 */
export function listBotChannelConversations<
  T extends Pick<
    SessionMeta,
    'id' | 'bot' | 'parentSessionId' | 'isArchived' | 'lastMessageAt' | 'createdAt'
  >,
>(sessions: readonly T[], botId: string | null | undefined): T[] {
  if (!botId) return [];
  return sessions
    .filter(
      (session) =>
        !session.isArchived &&
        !session.parentSessionId &&
        readSessionBotContextKind(session) === 'channel' &&
        readSessionBotId(session) === botId
    )
    .sort((a, b) => activityTime(b) - activityTime(a) || a.id.localeCompare(b.id));
}

const activityTime = (session: Pick<SessionMeta, 'lastMessageAt' | 'createdAt'>): number =>
  session.lastMessageAt ?? (Date.parse(session.createdAt) || 0);

/** The connection a channel conversation came in through (`channel:<connectionId>:<key>`). */
export function readChannelConnectionId(session: Pick<SessionMeta, 'bot'>): string | null {
  const [kind, connectionId] = session.bot?.contextKey?.split(':') ?? [];
  return kind === 'channel' && connectionId ? connectionId : null;
}

export function BotChannelConversations({
  conversations,
  connections,
  now,
  onOpenSession,
}: {
  conversations: readonly SessionMeta[];
  connections: readonly BotConnectionDoc[];
  now: Date;
  onOpenSession: (sessionId: SessionId) => void;
}) {
  const { t } = useTranslation();
  const liveStatuses = useAtomValue(sessionLiveStatusesAtom);
  const connectionsById = useMemo(
    () => new Map(connections.map((connection) => [connection.id as string, connection])),
    [connections]
  );
  if (conversations.length === 0) return null;
  return (
    <section {...stylex.props(styles.section)} data-testid="bot-channel-conversations">
      <h3 {...stylex.props(styles.heading)}>
        {t('bot.triggers.channel.conversations', 'Conversations')}
      </h3>
      <BotTaskBoardList>
        {conversations.map((session) => {
          const title = session.title?.trim() || t('sessions.untitled', 'Untitled task');
          const activity = getEffectiveSessionActivitySummary(session, undefined, liveStatuses);
          const connection = connectionsById.get(readChannelConnectionId(session) ?? '');
          return (
            <BotTaskBoardListRow
              key={session.id}
              data-bot-channel-conversation={session.id}
              title={title}
              titleTooltip={title}
              mention={{ sessionId: session.id, title }}
              onOpen={() => onOpenSession(session.id)}
              context={
                connection ? (
                  <span {...stylex.props(styles.connection)}>
                    <ConnectorBrandLogo pluginId={connection.pluginId} size={12} />
                    <span {...stylex.props(styles.truncate)}>{connection.title}</span>
                  </span>
                ) : null
              }
              status={
                <>
                  <SessionRowStatusIndicator
                    isWorking={activity.isWorking}
                    isWaitingPermission={activity.isWaitingPermission}
                    hasUnreadMessages={activity.hasUnreadMessages}
                    hasFailedTurn={activity.hasFailedTurn}
                  />
                  {activity.latestMessageAt > 0 ? (
                    <span>{formatCompactRelativeTime(activity.latestMessageAt, now)}</span>
                  ) : null}
                </>
              }
            />
          );
        })}
      </BotTaskBoardList>
    </section>
  );
}

const styles = stylex.create({
  section: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  heading: {
    margin: 0,
    paddingInline: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  connection: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    color: colors.tertiaryLabel,
  },
  truncate: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});
