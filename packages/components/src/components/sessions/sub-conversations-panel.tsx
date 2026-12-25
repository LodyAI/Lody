import * as stylex from '@stylexjs/stylex';
import { atom, useAtomValue } from 'jotai';
import { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  collectSessionTreeTargets,
  getServerNow,
  statusViewTier,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  childSessionsAtomFamily,
  openedSessionsAtomFamily,
  sideSessionsAtomFamily,
} from '@/atoms/doc-meta';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { useStableNow } from '@/hooks/use-stable-now';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  buildChildSessionsByParent,
  getEffectiveSessionActivitySummary,
  type EffectiveSessionActivitySummary,
} from './session-list-rows';
import { FocusScope, useListKeyboardNavigation } from '@/ui/focus-scope';
import { SessionRelationButton } from './session-relations-chip';

const styles = stylex.create({
  panel: { height: '100%', overflowY: 'auto', paddingInline: space[2], paddingBottom: space[3] },
  group: { display: 'flex', flexDirection: 'column', gap: space[1] },
  heading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[2],
    paddingTop: space[3],
    paddingBottom: space[1],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontWeight: 500,
  },
  count: { color: colors.tertiaryLabel, fontVariantNumeric: 'tabular-nums' },
  empty: {
    padding: space[4],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    textAlign: 'center',
  },
});

// Only subscribe the detail shell to the launcher's availability. A conversation
// opened from a contained Tab or Side Chat belongs to the same sidebar row.
export function useHasSubConversations(sessionId: SessionId | null) {
  return useAtomValue(
    useMemo(
      () =>
        atom((get) => {
          if (!sessionId) return false;
          const hasOpened = (id: SessionId) => get(openedSessionsAtomFamily(id)).length > 0;
          return (
            hasOpened(sessionId) ||
            get(childSessionsAtomFamily(sessionId)).some((tab) => hasOpened(tab.id)) ||
            get(sideSessionsAtomFamily(sessionId)).some((tab) => hasOpened(tab.id))
          );
        }),
      [sessionId]
    )
  );
}

type PanelProps = {
  sessionId: SessionId;
  onOpenSession: (target: SessionNavigationTarget) => void;
};

export function SubConversationsPanel(props: PanelProps) {
  const { allActiveSessions } = useVisibleSessionMetas();
  return <SubConversationList {...props} sessions={allActiveSessions} />;
}

const order = ['unread', 'idle', 'working', 'settled'] as const;
type Group = (typeof order)[number];
type Row = { session: SessionMeta; activity: EffectiveSessionActivitySummary };

export function SubConversationList({
  sessionId,
  sessions,
  onOpenSession,
}: PanelProps & { sessions: SessionMeta[] }) {
  const { t } = useTranslation();
  const scopeId = useId();
  useListKeyboardNavigation({ scopeId });
  const live = useAtomValue(sessionLiveStatusesAtom);
  const tick = useStableNow(30_000);
  const descendants = useMemo(
    () =>
      collectSessionTreeTargets(
        sessionId,
        sessions.filter((session) => !session.isArchived)
      ),
    [sessionId, sessions]
  );
  const groups = useMemo(() => {
    void tick;
    const now = getServerNow();
    const tabs = buildChildSessionsByParent(descendants);
    const result: Record<Group, Row[]> = { unread: [], idle: [], working: [], settled: [] };
    for (const session of descendants) {
      if (session.parentSessionId) continue;
      const activity = getEffectiveSessionActivitySummary(session, tabs, live, now);
      const tier = statusViewTier(
        {
          activityAt: activity.latestMessageAt,
          snoozedUntil: session.snoozedUntil,
          settledAt: session.settledAt,
        },
        now
      );
      const group = activity.isWorking
        ? 'working'
        : tier === 'settled'
          ? 'settled'
          : activity.hasUnreadMessages
            ? 'unread'
            : 'idle';
      result[group].push({ session, activity });
    }
    for (const rows of Object.values(result)) {
      rows.sort(
        (a, b) =>
          b.activity.latestMessageAt - a.activity.latestMessageAt ||
          a.session.id.localeCompare(b.session.id)
      );
    }
    return result;
  }, [descendants, live, tick]);

  const labels = {
    unread: t('today.status.unread', 'Unread'),
    idle: t('sessions.status.idle', 'Idle'),
    working: t('sessions.working', 'Working'),
    settled: t('sidebar.status.settled', 'Settled'),
  };
  if (order.every((group) => !groups[group].length)) {
    return (
      <p {...stylex.props(styles.empty)}>
        {t('sessions.sidebar.noSubConversations', 'No active sub-conversations')}
      </p>
    );
  }
  return (
    <FocusScope id={scopeId} {...stylex.props(styles.panel)}>
      {order.map((group) =>
        groups[group].length > 0 ? (
          <section key={group} aria-label={labels[group]} {...stylex.props(styles.group)}>
            <h3 {...stylex.props(styles.heading)}>
              {labels[group]}
              <span {...stylex.props(styles.count)}>{groups[group].length}</span>
            </h3>
            {groups[group].map(({ session, activity }) => (
              <SessionRelationButton
                panelRow={group === 'settled' ? 'settled' : 'active'}
                key={session.id}
                session={session}
                activity={activity}
                isCurrent={false}
                target={{ sessionId: session.id }}
                onOpenSession={onOpenSession}
              />
            ))}
          </section>
        ) : null
      )}
    </FocusScope>
  );
}
