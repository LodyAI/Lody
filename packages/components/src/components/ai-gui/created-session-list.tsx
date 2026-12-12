import { useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { styles as taskStyles } from './subagent-task-panel.stylex';
import { Ban, ChevronRight, GitBranchPlus, MessageSquare, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ComponentProps } from 'react';
import type { LodyOperationKind, SessionHistoryParsed } from '@lody/shared';
import { withClassName } from '@/lib/stylex';
import { AgentIcon } from '@/components/icons/agent-icon';
import {
  CreatedSessionOperationCard,
  useCreatedSessionIdentity,
  useOperationTargetTitle,
} from './created-session-operation-card';

export type OperationProgressGroupKind = 'create' | 'chat';

type Card = Omit<
  ComponentProps<typeof CreatedSessionOperationCard>,
  'onNavigateSession' | 'kind'
>;

export type OperationProgressGroup = {
  kind: OperationProgressGroupKind;
  cards: Card[];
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
  const cards: Card[] = [];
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

/** Pure `operation_progress` rows for coordinator conversations (excludes completion receipts). */
export function getCoordinatorOperationProgressGroup(
  message: SessionHistoryParsed
): OperationProgressGroup | null {
  if (message.role !== 'system') return null;
  let groupKind: OperationProgressGroupKind | null = null;
  const cards: Card[] = [];
  for (const item of message.items) {
    if (item.type !== 'operation_progress') return null;
    const nextKind = getOperationProgressGroupKind(item.operationKind);
    if (groupKind && groupKind !== nextKind) return null;
    groupKind = nextKind;
    cards.push(
      ...item.items.map((entry) => ({
        sessionId: entry.target.sessionId,
        fallbackTitle: entry.label,
        status: entry.status,
      }))
    );
  }
  return groupKind && cards.length ? { kind: groupKind, cards } : null;
}

const styles = stylex.create({
  header: { display: 'grid', minWidth: 0 },
  headerLabel: { flexGrow: 1, textAlign: 'start' },
  list: { minWidth: 0, scrollbarGutter: 'stable' },
  bounded: {
    // Five compact control rows, with four separators.
    maxHeight: `calc(5 * ${control.small} + 4px)`,
  },
  coordinatorRail: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1],
    minWidth: 0,
    paddingInlineStart: 42,
  },
  coordinatorRowBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    minWidth: 0,
    height: 30,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    backgroundColor: {
      default: colors.wellBackground,
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color',
    transitionDuration: '150ms',
  },
  coordinatorRowIcon: {
    width: 13,
    height: 13,
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  coordinatorRowIconFailed: {
    color: colors.destructive,
  },
  coordinatorRowTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
    color: colors.label,
  },
  coordinatorRowAgent: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
    maxWidth: 120,
    color: colors.secondaryLabel,
  },
  coordinatorRowAgentIcon: {
    width: 12,
    height: 12,
    flexShrink: 0,
  },
  coordinatorRowAgentEmoji: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    fontSize: 12,
    lineHeight: 1,
  },
  coordinatorRowAgentName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  coordinatorRowSep: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  coordinatorRowStatus: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  coordinatorRowStatusFailed: {
    color: colors.destructive,
  },
  coordinatorRowChevron: {
    width: 12,
    height: 12,
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
});

export function CreatedSessionList({
  cards,
  kind = 'create',
  onNavigateSession,
}: {
  cards: readonly Card[];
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
      {...(kind === 'chat' ? { 'data-sent-message-list': '' } : { 'data-created-session-list': '' })}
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
        <div {...stylex.props(taskStyles.header)}>
          <HeaderIcon aria-hidden="true" {...stylex.props(taskStyles.glyph)} />
          <span>{countLabel}</span>
        </div>
      )}
      <div
        id={id}
        {...withClassName(
          stylex.props(taskStyles.rows, styles.list, overflowing && !expanded && styles.bounded),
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

/** Single-line clickable child-conversation receipt row for coordinator chats. */
function CoordinatorDispatchedSessionRow({
  card,
  kind,
  onOpenTask,
  onNavigateSession,
}: {
  card: Card;
  kind: OperationProgressGroupKind;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: ComponentProps<typeof CreatedSessionOperationCard>['onNavigateSession'];
}) {
  const { t } = useTranslation();
  const title = useOperationTargetTitle(card.sessionId, card.fallbackTitle);
  const identity = useCreatedSessionIdentity(card.sessionId);
  const agentName = identity ? (identity.roleName ?? identity.providerName) : null;
  const isFailed = card.status === 'failed';
  const isCancelled = card.status === 'cancelled';
  const statusLabel = isFailed
    ? t('sessions.openedBy.status.failed', 'Failed')
    : isCancelled
      ? t('sessions.openedBy.status.cancelled', 'Cancelled')
      : kind === 'chat'
        ? t('sessions.operationProgress.status.created', 'Sent')
        : t('sessions.openedBy.status.created', 'Created');
  const LeadingIcon = isFailed
    ? X
    : isCancelled
      ? Ban
      : kind === 'chat'
        ? MessageSquare
        : GitBranchPlus;
  const handleClick = onOpenTask
    ? () => onOpenTask(card.sessionId)
    : onNavigateSession
      ? () => onNavigateSession({ sessionId: card.sessionId })
      : undefined;

  return (
    <button
      type="button"
      disabled={!handleClick}
      onClick={handleClick}
      title={agentName ? `${title} · ${agentName} · ${statusLabel}` : `${title} · ${statusLabel}`}
      aria-label={`${title} · ${statusLabel}`}
      data-coordinator-dispatched-session={card.sessionId}
      data-coordinator-dispatch-kind={kind}
      data-coordinator-dispatch-status={card.status}
      {...stylex.props(styles.coordinatorRowBtn)}
    >
      <LeadingIcon
        aria-hidden="true"
        {...stylex.props(styles.coordinatorRowIcon, isFailed && styles.coordinatorRowIconFailed)}
      />
      <span {...stylex.props(styles.coordinatorRowTitle)}>{title}</span>
      {identity && agentName ? (
        <>
          <span aria-hidden="true" {...stylex.props(styles.coordinatorRowSep)}>
            ·
          </span>
          <span {...stylex.props(styles.coordinatorRowAgent)}>
            {identity.roleEmoji ? (
              <span aria-hidden="true" {...stylex.props(styles.coordinatorRowAgentEmoji)}>
                {identity.roleEmoji}
              </span>
            ) : (
              <AgentIcon
                cliType={identity.cliType}
                agentType={identity.agentType}
                brandId={identity.brandId}
                env={identity.env}
                className={stylex.props(styles.coordinatorRowAgentIcon).className}
              />
            )}
            <span {...stylex.props(styles.coordinatorRowAgentName)}>{agentName}</span>
          </span>
        </>
      ) : null}
      <span aria-hidden="true" {...stylex.props(styles.coordinatorRowSep)}>
        ·
      </span>
      <span
        {...stylex.props(
          styles.coordinatorRowStatus,
          isFailed && styles.coordinatorRowStatusFailed
        )}
      >
        {statusLabel}
      </span>
      {handleClick ? (
        <ChevronRight aria-hidden="true" {...stylex.props(styles.coordinatorRowChevron)} />
      ) : null}
    </button>
  );
}

export function CoordinatorDispatchedSessionList({
  cards,
  kind = 'create',
  onOpenTask,
  onNavigateSession,
}: {
  cards: readonly Card[];
  kind?: OperationProgressGroupKind;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: ComponentProps<typeof CreatedSessionOperationCard>['onNavigateSession'];
}) {
  if (cards.length === 0) return null;
  return (
    <div
      data-coordinator-dispatched-list={kind}
      {...stylex.props(styles.coordinatorRail)}
    >
      {cards.map((card, index) => (
        <CoordinatorDispatchedSessionRow
          key={`${card.sessionId}-${index}`}
          card={card}
          kind={kind}
          onOpenTask={onOpenTask}
          onNavigateSession={onNavigateSession}
        />
      ))}
    </div>
  );
}

/** One readable line from a reply preview: collapsed whitespace, capped length. */
export const summarizeOperationOutput = (text: string | undefined): string | undefined => {
  const collapsed = text?.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > 240 ? `${collapsed.slice(0, 240)}…` : collapsed;
};
