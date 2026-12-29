import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { CheckCircle2, GitBranchPlus, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space } from '@lody/ui/tokens/scales.stylex';
import type { SessionHistoryParsed, SessionId, SessionSettledTarget } from '@lody/shared';

import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { withClassName } from '@/lib/stylex';
import {
  CreatedSessionList,
  getOperationProgressGroup,
  type OperationProgressCard,
  type OperationProgressGroupKind,
} from './created-session-list';
import { CreatedSessionOperationCard } from './created-session-operation-card';
import {
  SettledSessionList,
  deduplicateSettledTargets,
  getSettledSessionGroup,
} from './settled-session-list';
import { styles as taskStyles } from './subagent-task-panel.stylex';

export type SessionActivitySection =
  | { kind: OperationProgressGroupKind; cards: OperationProgressCard[] }
  | { kind: 'settled'; targets: SessionSettledTarget[] };

/**
 * A system message made only of session activity (create/chat progress records and
 * parent-side settled notices), split per action kind in order of first appearance.
 * Any other item keeps the message out of the activity panel.
 */
export function getSessionActivitySections(
  message: SessionHistoryParsed,
  currentSessionId: SessionId
): SessionActivitySection[] | null {
  if (message.role !== 'system' || message.items.length === 0) return null;
  const sections: SessionActivitySection[] = [];
  for (const item of message.items) {
    if (item.type === 'operation_progress' && item.items.length === 0) continue;
    const single: SessionHistoryParsed = { ...message, items: [item] };
    const progress = getOperationProgressGroup(single);
    if (progress) {
      const section = sections.find((entry) => entry.kind === progress.kind);
      if (section && section.kind !== 'settled') section.cards.push(...progress.cards);
      else sections.push({ kind: progress.kind, cards: [...progress.cards] });
      continue;
    }
    const settled = getSettledSessionGroup(single, currentSessionId);
    if (!settled) return null;
    const section = sections.find((entry) => entry.kind === 'settled');
    if (section?.kind === 'settled') section.targets.push(...settled);
    else sections.push({ kind: 'settled', targets: [...settled] });
  }
  return sections.length > 0 ? sections : null;
}

/** One target Session with everything the grouped records did to it. */
type SessionActivityRow = {
  sessionId: SessionId;
  /** The latest create/chat record for this Session; its status drives the mark. */
  latest?: OperationProgressCard & { kind: OperationProgressGroupKind };
  settled?: SessionSettledTarget;
};

const buildActivityRows = (sections: readonly SessionActivitySection[]): SessionActivityRow[] => {
  const rows = new Map<SessionId, SessionActivityRow>();
  const rowFor = (sessionId: SessionId) => {
    let row = rows.get(sessionId);
    if (!row) {
      row = { sessionId };
      rows.set(sessionId, row);
    }
    return row;
  };
  for (const section of sections) {
    if (section.kind === 'settled') {
      for (const target of deduplicateSettledTargets(section.targets)) {
        rowFor(target.sessionId).settled = target;
      }
      continue;
    }
    for (const card of section.cards) {
      const row = rowFor(card.sessionId);
      row.latest = { ...card, kind: section.kind };
    }
  }
  return [...rows.values()];
};

const VISIBLE_ROWS = 5;

const styles = stylex.create({
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    minWidth: 0,
    height: control.small,
    paddingInline: button.paddingXSmall,
    fontSize: button.text,
    lineHeight: 1.35,
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'none',
    color: colors.secondaryLabel,
  },
  headerGlyph: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    transform: 'translateY(-0.5px)',
  },
  headerText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  list: { minWidth: 0 },
  scrollable: { scrollbarGutter: 'stable' },
  bounded: { maxHeight: `calc(${VISIBLE_ROWS} * ${control.small} + ${VISIBLE_ROWS - 1}px)` },
});

/**
 * Adjacent session activity of more than one kind (e.g. send then settle) shares one
 * card with one row per target Session; a single kind keeps its own panel.
 */
export function SessionActivityPanel({
  sections,
  onNavigateSession,
}: {
  sections: readonly SessionActivitySection[];
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  if (sections.length === 1) {
    const [section] = sections;
    return section!.kind === 'settled' ? (
      <SettledSessionList targets={section!.targets} onNavigateSession={onNavigateSession} />
    ) : (
      <CreatedSessionList
        cards={section!.cards}
        kind={section!.kind}
        onNavigateSession={onNavigateSession}
      />
    );
  }

  const rows = buildActivityRows(sections);
  const summary = sections
    .map((section) => {
      if (section.kind === 'settled')
        return t('sessions.settledHistory.count', {
          count: deduplicateSettledTargets(section.targets).length,
        });
      return section.kind === 'chat'
        ? t('sessions.operationProgress.sentCount', { count: section.cards.length })
        : t('sessions.openedBy.childCount', { count: section.cards.length });
    })
    .join(' · ');
  const HeaderIcon = sections.some((section) => section.kind === 'chat')
    ? MessageSquare
    : sections.some((section) => section.kind === 'create')
      ? GitBranchPlus
      : CheckCircle2;
  const overflowing = rows.length > VISIBLE_ROWS;

  return (
    <div data-session-activity-panel="" {...stylex.props(taskStyles.panel)}>
      <div {...stylex.props(styles.header)}>
        <HeaderIcon aria-hidden="true" {...stylex.props(styles.headerGlyph)} />
        <span title={summary} {...stylex.props(styles.headerText)}>
          {summary}
        </span>
      </div>
      <div
        id={id}
        {...withClassName(
          stylex.props(
            taskStyles.rows,
            styles.list,
            overflowing && styles.scrollable,
            overflowing && styles.bounded
          ),
          'scrollbar-pro'
        )}
        data-vaul-no-drag=""
        tabIndex={overflowing ? 0 : undefined}
        role="region"
        aria-label={summary}
      >
        {rows.map((row, index) => (
          <div
            key={row.sessionId}
            data-session-activity-row={row.sessionId}
            {...stylex.props(index > 0 && taskStyles.rowRuled)}
          >
            <CreatedSessionOperationCard
              sessionId={row.sessionId}
              fallbackTitle={row.latest?.fallbackTitle ?? row.settled?.title}
              status={row.latest?.status ?? 'succeeded'}
              kind={row.latest?.kind ?? 'chat'}
              settled={!!row.settled && !row.settled.deferred}
              detail={
                row.settled?.deferred
                  ? t('sessions.settledHistory.deferred', 'Settles on completion')
                  : undefined
              }
              onNavigateSession={onNavigateSession}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
