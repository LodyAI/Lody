import { useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space } from '@lody/ui/tokens/scales.stylex';
import { styles as taskStyles } from './subagent-task-panel.stylex';
import { ChevronRight, GitBranchPlus, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ComponentProps } from 'react';
import type { LodyOperationKind, SessionHistoryParsed } from '@lody/shared';
import { withClassName } from '@/lib/stylex';
import { CreatedSessionOperationCard } from './created-session-operation-card';

export type OperationProgressGroupKind = 'create' | 'chat';

export type OperationProgressCard = Omit<
  ComponentProps<typeof CreatedSessionOperationCard>,
  'onNavigateSession' | 'kind'
>;

export type OperationProgressGroup = {
  kind: OperationProgressGroupKind;
  cards: OperationProgressCard[];
};

export const getOperationProgressGroupKind = (
  operationKind: LodyOperationKind
): OperationProgressGroupKind =>
  operationKind === 'session_chat' || operationKind === 'session_chat_many' ? 'chat' : 'create';

/** Only pure same-kind progress records may coalesce; notices, failures, and chat completions stay separate. */
export function getOperationProgressGroup(
  message: SessionHistoryParsed
): OperationProgressGroup | null {
  if (message.role !== 'system') return null;
  let groupKind: OperationProgressGroupKind | null = null;
  const claimKind = (next: OperationProgressGroupKind): boolean => {
    if (groupKind && groupKind !== next) return false;
    groupKind = next;
    return true;
  };
  const cards: OperationProgressCard[] = [];
  for (const item of message.items) {
    if (item.type === 'operation_progress') {
      if (!claimKind(getOperationProgressGroupKind(item.operationKind))) return null;
      cards.push(
        ...item.items.map((entry) => ({
          sessionId: entry.target.sessionId,
          fallbackTitle: entry.label,
          status: entry.status,
        }))
      );
    } else if (
      item.type === 'operation_completion' &&
      (item.operationKind === 'session_create' || item.operationKind === 'session_create_many') &&
      !item.progressMessageId &&
      item.completion.type === 'result' &&
      item.completion.value.items.length > 0
    ) {
      if (!claimKind('create')) return null;
      for (const entry of item.completion.value.items) {
        if (!entry.target || entry.status !== 'succeeded') return null;
        cards.push({
          sessionId: entry.target.sessionId,
          fallbackTitle: entry.label,
          status: entry.status,
          detail: summarizeOperationOutput(entry.output?.text),
        });
      }
    } else return null;
  }
  return groupKind && cards.length ? { kind: groupKind, cards } : null;
}

const styles = stylex.create({
  header: { display: 'grid', minWidth: 0 },
  headerStatic: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    height: control.small,
    margin: 0,
    paddingInline: button.paddingXSmall,
    fontFamily: 'inherit',
    fontSize: button.text,
    lineHeight: 1.35,
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'start',
    userSelect: 'none',
    color: colors.secondaryLabel,
    cursor: 'default',
  },
  headerGlyph: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    transform: 'translateY(-0.5px)',
  },
  headerLabel: { flexGrow: 1, textAlign: 'start', fontVariantNumeric: 'tabular-nums' },
  list: { minWidth: 0 },
  // Only a list that can scroll reserves the gutter; otherwise its rows would end
  // short of the settled-session card rows stacked beside it.
  scrollable: { scrollbarGutter: 'stable' },
  bounded: {
    // Five compact control rows, with four separators.
    maxHeight: `calc(5 * ${control.small} + 4px)`,
  },
});

export function CreatedSessionList({
  cards,
  kind = 'create',
  onNavigateSession,
}: {
  cards: readonly OperationProgressCard[];
  kind?: OperationProgressGroupKind;
  onNavigateSession?: ComponentProps<typeof CreatedSessionOperationCard>['onNavigateSession'];
}) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const overflowing = cards.length > 5;
  if (cards.length === 0) return null;
  const HeaderIcon = kind === 'chat' ? MessageSquare : GitBranchPlus;
  const countLabel =
    kind === 'chat'
      ? t('sessions.operationProgress.sentCount', { count: cards.length })
      : t('sessions.openedBy.childCount', { count: cards.length });
  const toggleLabel =
    kind === 'chat'
      ? expanded
        ? t('sessions.operationProgress.collapseSent', { count: cards.length })
        : t('sessions.operationProgress.expandSent', { count: cards.length })
      : expanded
        ? t('sessions.openedBy.collapseChildren', { count: cards.length })
        : t('sessions.openedBy.expandChildren', { count: cards.length });
  return (
    <div
      {...stylex.props(taskStyles.panel)}
      {...(kind === 'chat'
        ? { 'data-sent-message-list': '' }
        : { 'data-created-session-list': '' })}
    >
      {overflowing ? (
        <div {...stylex.props(styles.header)}>
          <Button
            variant="ghost"
            size="small"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded((value) => !value)}
          >
            <span {...stylex.props(taskStyles.line)}>
              <ChevronRight
                aria-hidden="true"
                {...stylex.props(taskStyles.chevron, expanded && taskStyles.chevronOpen)}
              />
              <span {...stylex.props(styles.headerLabel)}>{toggleLabel}</span>
            </span>
          </Button>
        </div>
      ) : (
        <div {...stylex.props(styles.headerStatic)}>
          <HeaderIcon aria-hidden="true" {...stylex.props(styles.headerGlyph)} />
          <span>{countLabel}</span>
        </div>
      )}
      <div
        id={id}
        {...withClassName(
          stylex.props(
            taskStyles.rows,
            styles.list,
            overflowing && styles.scrollable,
            overflowing && !expanded && styles.bounded
          ),
          'scrollbar-pro'
        )}
        data-vaul-no-drag=""
        tabIndex={overflowing ? 0 : undefined}
        role="region"
        aria-label={countLabel}
      >
        {cards.map((card, index) => (
          <div
            key={`${card.sessionId}-${index}`}
            {...stylex.props(index > 0 && taskStyles.rowRuled)}
          >
            <CreatedSessionOperationCard
              {...card}
              kind={kind}
              onNavigateSession={onNavigateSession}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/** One readable line from a reply preview: collapsed whitespace, capped length. */
export const summarizeOperationOutput = (text: string | undefined): string | undefined => {
  const collapsed = text?.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > 240 ? `${collapsed.slice(0, 240)}…` : collapsed;
};
