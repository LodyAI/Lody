import * as stylex from '@stylexjs/stylex';
import {
  COORDINATOR_CLIENT_COMMANDS,
  type CoordinatorActionSpec,
  type CoordinatorCardKind,
  type SessionPullRequestView,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { conversation } from '@/components/ai-gui/conversation.tokens.stylex';
import { control, corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  Play,
  Sparkles,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ResolvedCoordinatorAction,
  ResolvedCoordinatorProactiveCard,
} from './coordinator-action-engine';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const COLLAPSE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const SUCCESS_FILM = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const ACCENT_FILM = `color-mix(in oklab, transparent, ${colors.accent} 14%)`;

const styles = stylex.create({
  outerPresenceGrid: {
    display: 'grid',
    gridTemplateRows: '1fr',
    opacity: 1,
    width: '100%',
    minWidth: 0,
    transitionProperty: 'grid-template-rows, opacity',
    transitionDuration: { default: '200ms', [REDUCED_MOTION]: '0ms' },
    transitionTimingFunction: COLLAPSE_EASE,
  },
  outerPresenceHidden: {
    gridTemplateRows: '0fr',
    opacity: 0,
    pointerEvents: 'none',
  },
  collapseGrid: {
    display: 'grid',
    gridTemplateRows: '0fr',
    opacity: 0,
    transitionProperty: 'grid-template-rows, opacity',
    transitionDuration: { default: '200ms', [REDUCED_MOTION]: '0ms' },
    transitionTimingFunction: COLLAPSE_EASE,
  },
  collapseGridOpen: {
    gridTemplateRows: '1fr',
    opacity: 1,
  },
  collapseInner: {
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  /* Room for the chips' raised shadow inside the clipping grid cell. */
  collapsePad: {
    paddingBlock: 3,
    paddingInline: 2,
  },

  fallbackBubble: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    width: 'fit-content',
    maxWidth: '100%',
    minWidth: 0,
    marginBottom: space[2],
    borderRadius: conversation.bubbleRadius,
    borderStartStartRadius: radius.mini,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    paddingInline: conversation.bubblePaddingInline,
    paddingBlock: conversation.bubblePaddingBlock,
    color: conversation.reading,
  },
  fallbackTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fallbackSummary: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },

  receipt: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    minWidth: 0,
    height: 26,
    paddingInline: space[2],
    marginInlineStart: -2,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  receiptMark: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: SUCCESS_FILM,
    color: colors.success,
  },
  receiptMarkBusy: {
    backgroundColor: 'transparent',
    color: colors.accent,
  },
  receiptMarkMuted: {
    backgroundColor: 'transparent',
    color: colors.tertiaryLabel,
  },
  receiptStatus: {
    flexShrink: 0,
    fontWeight: 500,
  },
  receiptTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
    color: colors.label,
  },
  receiptChevron: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  receiptChevronOpen: {
    transform: 'rotate(180deg)',
  },

  chipsStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100%',
    minWidth: 0,
  },
  chipsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  chipInner: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  chipLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '22rem',
  },
  chipHint: {
    minHeight: text.footnoteLeading,
    paddingInlineStart: 4,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  chipCompletedMark: {
    color: colors.success,
  },

  listStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100%',
    minWidth: 0,
  },
  listRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    minWidth: 0,
    paddingBlock: 9,
    paddingInline: 12,
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.raisedBackground,
      ':hover': `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 4%)`,
    },
    boxShadow: shadow.raised,
    backgroundImage: sheen.raised,
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, opacity, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    ':active': { transform: 'translateY(1px)' },
  },
  listRowPrimary: {
    boxShadow: `0 0 0 1.5px ${colors.accent}, ${shadow.raised}`,
  },
  listRowPassive: {
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    backgroundImage: 'none',
    boxShadow: 'none',
    color: colors.secondaryLabel,
  },
  listRowStatic: {
    cursor: 'default',
    ':active': { transform: 'none' },
  },
  listRowDisabled: {
    opacity: control.disabledOpacity,
    cursor: 'not-allowed',
  },
  listLead: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: 24,
    height: 24,
    borderRadius: radius.small,
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
  },
  listLeadPrimary: {
    backgroundColor: ACCENT_FILM,
    color: colors.accent,
  },
  listLeadCompleted: {
    backgroundColor: SUCCESS_FILM,
    color: colors.success,
  },
  listLeadPassive: {
    backgroundColor: 'transparent',
    color: colors.tertiaryLabel,
  },
  listBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    flex: 1,
    minWidth: 0,
  },
  listTitleRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  listLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    overflowWrap: 'anywhere',
  },
  listDescription: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  listTrail: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  listTrailPrimary: {
    color: colors.accent,
  },
  iconSlot: {
    flexShrink: 0,
  },
  spinner: {
    width: 12,
    height: 12,
    flexShrink: 0,
  },
});

type OptimisticCardChoice = {
  kind: 'action';
  spec: CoordinatorActionSpec;
  phase: 'sending' | 'settled';
};

export function shouldCoordinatorActionCollapseCard(
  spec: CoordinatorActionSpec,
  cardKind: CoordinatorCardKind
): boolean {
  if (spec.intent.kind === 'client_command') {
    if (spec.intent.command === COORDINATOR_CLIENT_COMMANDS.panelOpen) {
      return Boolean(spec.intent.params?.handoff === true || cardKind === 'handoff');
    }
    return true;
  }
  return spec.intent.mode !== 'prefill';
}

function ActionIcon({ icon, defaultKind }: { icon?: string; defaultKind?: string }) {
  switch (icon ?? defaultKind) {
    case 'check':
      return <Check size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    case 'git-merge':
      return <GitMerge size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    case 'git-pull-request':
      return <GitPullRequest size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    case 'message-square':
      return <MessageSquare size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    case 'external-link':
      return <ExternalLink size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    case 'play':
      return <Play size={12} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
    default:
      return <Sparkles size={13} {...stylex.props(styles.iconSlot)} aria-hidden="true" />;
  }
}

type DecisionOptionsLayout = 'chips' | 'list';

/**
 * The choices under a coordinator decision. Inline in the stream they are
 * quick-reply chips: the recommended choice is the ink button, the others stand
 * raised beside it, and the hovered choice's description reads underneath. The
 * Needs-You island lists them as full rows with their descriptions.
 */
export function CoordinatorDecisionOptionsList({
  actions,
  inFlightId,
  onSelectAction,
  onSkipForNow,
  layout = 'chips',
}: {
  actions: readonly ResolvedCoordinatorAction[];
  inFlightId?: string | null;
  onSelectAction?: (action: CoordinatorActionSpec) => void;
  onSkipForNow?: () => void;
  layout?: DecisionOptionsLayout;
}) {
  const { t } = useTranslation();
  const busyAny = Boolean(inFlightId);
  const [hintId, setHintId] = useState<string | null>(null);
  const skipLabel = t('projectMode.card.skipForNow', 'Not now');

  const resolveState = (resolved: ResolvedCoordinatorAction) => {
    const { spec, liveState } = resolved;
    const isBusy = inFlightId === spec.id || liveState === 'running';
    const isCompleted = liveState === 'completed';
    const isDisabled = liveState === 'disabled' || !onSelectAction;
    const interactive = !isBusy && !isCompleted && !isDisabled && !busyAny;
    const isPrimary = spec.tone === 'primary' && liveState === 'ready';
    return { isBusy, isCompleted, interactive, isPrimary };
  };

  if (layout === 'chips') {
    const hinted =
      actions.find((item) => item.spec.id === hintId) ??
      actions.find((item) => item.spec.tone === 'primary' && item.liveState === 'ready') ??
      null;
    const hintText = hinted?.spec.description ?? hinted?.statusBadgeLabel ?? null;
    return (
      <div {...stylex.props(styles.chipsStack)} data-coordinator-action-bar="">
        <div {...stylex.props(styles.chipsRow)} onPointerLeave={() => setHintId(null)}>
          {actions.map((resolved) => {
            const { spec, liveState } = resolved;
            const { isBusy, isCompleted, interactive, isPrimary } = resolveState(resolved);
            return (
              <Button
                key={spec.id}
                size="small"
                shape="pill"
                variant={isPrimary ? 'primary' : 'secondary'}
                tone={spec.tone === 'danger' ? 'destructive' : 'neutral'}
                disabled={!interactive && !isBusy && !isCompleted}
                aria-disabled={!interactive || undefined}
                title={spec.description}
                data-coordinator-action-id={spec.id}
                data-coordinator-action-state={isBusy ? 'running' : liveState}
                onPointerEnter={() => setHintId(spec.id)}
                onFocus={() => setHintId(spec.id)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!interactive) return;
                  onSelectAction?.(spec);
                }}
              >
                <span {...stylex.props(styles.chipInner)}>
                  {isBusy ? (
                    <Spinner label={null} {...stylex.props(styles.spinner)} />
                  ) : isCompleted ? (
                    <Check
                      size={13}
                      aria-hidden="true"
                      {...stylex.props(styles.iconSlot, styles.chipCompletedMark)}
                    />
                  ) : isPrimary ? (
                    <Sparkles size={12} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
                  ) : null}
                  <span {...stylex.props(styles.chipLabel)}>{spec.label}</span>
                </span>
              </Button>
            );
          })}
          {onSkipForNow ? (
            <Button
              size="small"
              shape="pill"
              variant="ghost"
              disabled={busyAny}
              data-coordinator-card-dismiss=""
              onClick={(event) => {
                event.stopPropagation();
                if (busyAny) return;
                onSkipForNow();
              }}
            >
              {skipLabel}
            </Button>
          ) : null}
        </div>
        {hintText ? <div {...stylex.props(styles.chipHint)}>{hintText}</div> : null}
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.listStack)} data-coordinator-action-bar="">
      {actions.map((resolved) => {
        const { spec, liveState, statusBadgeLabel } = resolved;
        const { isBusy, isCompleted, interactive, isPrimary } = resolveState(resolved);
        const defaultIcon =
          spec.intent.kind === 'session_dispatch'
            ? 'play'
            : spec.intent.kind === 'client_command'
              ? 'check'
              : 'sparkles';
        return (
          <button
            key={spec.id}
            type="button"
            disabled={!interactive}
            data-coordinator-action-id={spec.id}
            data-coordinator-action-state={isBusy ? 'running' : liveState}
            onClick={(event) => {
              event.stopPropagation();
              if (!interactive) return;
              onSelectAction?.(spec);
            }}
            {...stylex.props(
              styles.listRow,
              isPrimary && interactive && styles.listRowPrimary,
              !interactive && styles.listRowStatic,
              liveState === 'disabled' && styles.listRowDisabled
            )}
          >
            <span
              {...stylex.props(
                styles.listLead,
                isPrimary && styles.listLeadPrimary,
                isCompleted && styles.listLeadCompleted
              )}
            >
              {isBusy ? (
                <Spinner label={null} {...stylex.props(styles.spinner)} />
              ) : isCompleted ? (
                <Check size={13} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
              ) : (
                <ActionIcon icon={spec.icon} defaultKind={defaultIcon} />
              )}
            </span>
            <span {...stylex.props(styles.listBody)}>
              <span {...stylex.props(styles.listTitleRow)}>
                <span {...stylex.props(styles.listLabel)}>{spec.label}</span>
                {isPrimary ? (
                  <Badge tone="running">{t('projectMode.card.recommended', 'Recommended')}</Badge>
                ) : null}
                {statusBadgeLabel ? <Badge tone="neutral">{statusBadgeLabel}</Badge> : null}
              </span>
              {spec.description ? (
                <span {...stylex.props(styles.listDescription)}>{spec.description}</span>
              ) : null}
            </span>
            {interactive ? (
              <span
                {...stylex.props(styles.listTrail, isPrimary && styles.listTrailPrimary)}
                aria-hidden="true"
              >
                <ArrowRight size={14} />
              </span>
            ) : null}
          </button>
        );
      })}
      {onSkipForNow ? (
        <button
          type="button"
          disabled={busyAny}
          data-coordinator-card-dismiss=""
          onClick={(event) => {
            event.stopPropagation();
            if (busyAny) return;
            onSkipForNow();
          }}
          {...stylex.props(styles.listRow, styles.listRowPassive)}
        >
          <span {...stylex.props(styles.listLead, styles.listLeadPassive)}>
            <Clock size={13} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
          </span>
          <span {...stylex.props(styles.listBody)}>
            <span {...stylex.props(styles.listLabel)}>{skipLabel}</span>
          </span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * Quick replies beneath a coordinator bubble. Never repeats the bubble's prose
 * when attached to one (`hasBubbleBody`); once a choice is made it settles into
 * a one-line receipt, and the whole receipt toggles the options back open.
 */
export function CoordinatorProactiveCard({
  card,
  hasBubbleBody = true,
  superseded = false,
  onExecuteAction,
  onDismiss,
}: {
  card: ResolvedCoordinatorProactiveCard;
  hasBubbleBody?: boolean;
  superseded?: boolean;
  onExecuteAction?: (action: CoordinatorActionSpec) => Promise<void> | void;
  onDismiss?: () => Promise<void> | void;
  onOpenTask?: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
}) {
  const { t } = useTranslation();
  const [inFlightId, setInFlightId] = useState<string | null>(null);
  const [optimisticChoice, setOptimisticChoice] = useState<OptimisticCardChoice | null>(null);
  const [optimisticDismissed, setOptimisticDismissed] = useState(false);
  const [manualExpanded, setManualExpanded] = useState(false);

  const isCardDismissed = Boolean(card.isDismissed || optimisticDismissed);

  const activeSummary = (() => {
    if (optimisticChoice?.kind === 'action') {
      const matched = card.actions.find((item) => item.spec.id === optimisticChoice.spec.id);
      const isSending = optimisticChoice.phase === 'sending';
      const isRunning = !isSending && matched?.liveState === 'running';
      return {
        isBusy: isSending || isRunning,
        isMuted: false,
        statusLabel: isSending
          ? t('projectMode.card.statusSending', 'Sending…')
          : isRunning
            ? t('projectMode.board.working', 'In progress')
            : (matched?.statusBadgeLabel ?? t('projectMode.card.statusSelected', 'Selected')),
        actionTitle: optimisticChoice.spec.label,
      };
    }
    if (card.chosenAction) {
      const isRunning = card.chosenAction.liveState === 'running';
      return {
        isBusy: isRunning,
        isMuted: false,
        statusLabel: isRunning
          ? t('projectMode.board.working', 'In progress')
          : (card.chosenAction.statusBadgeLabel ??
            t('projectMode.card.statusSelected', 'Selected')),
        actionTitle: card.chosenAction.spec.label,
      };
    }
    if (card.customFeedbackSummary) {
      return {
        isBusy: false,
        isMuted: false,
        statusLabel: t('projectMode.card.statusFeedbackSent', 'Replied'),
        actionTitle: card.customFeedbackSummary,
      };
    }
    if (isCardDismissed) {
      return {
        isBusy: false,
        isMuted: true,
        statusLabel: t('projectMode.card.statusSkipped', 'Skipped'),
        actionTitle: null,
      };
    }
    return null;
  })();

  const shouldHideCard = superseded && activeSummary === null;
  const [mountedVisible, setMountedVisible] = useState(() => !shouldHideCard);

  useEffect(() => {
    if (!shouldHideCard) {
      setMountedVisible(true);
    }
  }, [shouldHideCard]);

  useEffect(() => {
    if (
      optimisticChoice?.kind === 'action' &&
      optimisticChoice.phase === 'settled' &&
      card.chosenAction?.spec.id === optimisticChoice.spec.id
    ) {
      setOptimisticChoice(null);
    }
  }, [card.chosenAction, optimisticChoice]);

  if (shouldHideCard && !mountedVisible) {
    return null;
  }

  const isCollapsed = activeSummary !== null && !manualExpanded;

  const handleActionClick = (spec: CoordinatorActionSpec) => {
    if (!onExecuteAction) return;
    setInFlightId(spec.id);
    const collapses = shouldCoordinatorActionCollapseCard(spec, card.kind);
    if (collapses) {
      setManualExpanded(false);
      setOptimisticChoice({ kind: 'action', spec, phase: 'sending' });
    }
    Promise.resolve(onExecuteAction(spec))
      .then(() => {
        if (collapses) {
          setOptimisticChoice((prev) =>
            prev?.kind === 'action' && prev.spec.id === spec.id
              ? { ...prev, phase: 'settled' }
              : prev
          );
        }
      })
      .catch(() => {
        if (collapses) {
          setOptimisticChoice((prev) =>
            prev?.kind === 'action' && prev.spec.id === spec.id ? null : prev
          );
        }
      })
      .finally(() => {
        setInFlightId((prev) => (prev === spec.id ? null : prev));
      });
  };

  const handleDismissClick = () => {
    setManualExpanded(false);
    setOptimisticDismissed(true);
    void onDismiss?.();
  };

  const toggleLabel = isCollapsed
    ? t('projectMode.card.expandDetails', 'Show options')
    : t('projectMode.card.collapseDetails', 'Collapse options');

  return (
    <div
      aria-hidden={shouldHideCard}
      inert={shouldHideCard}
      onTransitionEnd={(event) => {
        if (shouldHideCard && event.target === event.currentTarget) {
          setMountedVisible(false);
        }
      }}
      {...stylex.props(styles.outerPresenceGrid, shouldHideCard && styles.outerPresenceHidden)}
    >
      <div {...stylex.props(styles.collapseInner)}>
        {!hasBubbleBody ? (
          <div {...stylex.props(styles.fallbackBubble)}>
            <h4 {...stylex.props(styles.fallbackTitle)}>{card.title}</h4>
            {card.summary ? <p {...stylex.props(styles.fallbackSummary)}>{card.summary}</p> : null}
          </div>
        ) : null}

        <div
          data-coordinator-proactive-card=""
          data-coordinator-card-collapsed={isCollapsed ? '' : undefined}
          data-coordinator-card-superseded={shouldHideCard ? '' : undefined}
          data-coordinator-card-dismissed={isCardDismissed ? '' : undefined}
        >
          {activeSummary ? (
            <button
              type="button"
              aria-expanded={!isCollapsed}
              title={toggleLabel}
              onClick={() => setManualExpanded((prev) => !prev)}
              data-coordinator-card-summary-bar=""
              data-coordinator-card-expand={isCollapsed ? '' : undefined}
              data-coordinator-card-collapse={isCollapsed ? undefined : ''}
              {...stylex.props(styles.receipt)}
            >
              <span
                {...stylex.props(
                  styles.receiptMark,
                  activeSummary.isBusy && styles.receiptMarkBusy,
                  activeSummary.isMuted && styles.receiptMarkMuted
                )}
              >
                {activeSummary.isBusy ? (
                  <Spinner label={null} {...stylex.props(styles.spinner)} />
                ) : activeSummary.isMuted ? (
                  <Clock size={12} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
                ) : (
                  <Check size={11} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
                )}
              </span>
              <span {...stylex.props(styles.receiptStatus)}>{activeSummary.statusLabel}</span>
              {activeSummary.actionTitle ? (
                <span title={activeSummary.actionTitle} {...stylex.props(styles.receiptTitle)}>
                  {activeSummary.actionTitle}
                </span>
              ) : null}
              <ChevronDown
                size={13}
                aria-hidden="true"
                {...stylex.props(styles.receiptChevron, !isCollapsed && styles.receiptChevronOpen)}
              />
            </button>
          ) : null}

          <div
            aria-hidden={isCollapsed}
            inert={isCollapsed}
            {...stylex.props(styles.collapseGrid, !isCollapsed && styles.collapseGridOpen)}
          >
            <div {...stylex.props(styles.collapseInner)}>
              <div {...stylex.props(styles.collapsePad)}>
                <CoordinatorDecisionOptionsList
                  actions={card.actions}
                  inFlightId={inFlightId}
                  onSelectAction={onExecuteAction ? handleActionClick : undefined}
                  onSkipForNow={
                    activeSummary === null && onDismiss ? handleDismissClick : undefined
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
