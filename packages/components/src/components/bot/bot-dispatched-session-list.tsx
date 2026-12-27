import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Ban, ChevronRight, GitBranchPlus, MessageSquare, X } from 'lucide-react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  OperationProgressGroup,
  OperationProgressGroupKind,
} from '@/components/ai-gui/created-session-list';
import {
  type CreatedSessionOperationCard,
  useCreatedSessionIdentity,
  useOperationTargetTitle,
} from '@/components/ai-gui/created-session-operation-card';
import { AgentIcon } from '@/components/icons/agent-icon';

export { getBotOperationProgressGroup } from './bot-stream-model';

type Card = OperationProgressGroup['cards'][number];
type NavigateSession = ComponentProps<typeof CreatedSessionOperationCard>['onNavigateSession'];

const styles = stylex.create({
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
    fontSize: text.footnoteSize,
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

/** Single-line clickable child-conversation receipt row for Bot chats. */
function BotDispatchedSessionRow({
  card,
  kind,
  onOpenTask,
  onNavigateSession,
}: {
  card: Card;
  kind: OperationProgressGroupKind;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: NavigateSession;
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

export function BotDispatchedSessionList({
  cards,
  kind = 'create',
  onOpenTask,
  onNavigateSession,
}: {
  cards: readonly Card[];
  kind?: OperationProgressGroupKind;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: NavigateSession;
}) {
  if (cards.length === 0) return null;
  return (
    <div data-bot-dispatched-list={kind} {...stylex.props(styles.coordinatorRail)}>
      {cards.map((card, index) => (
        <BotDispatchedSessionRow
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
