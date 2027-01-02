import * as stylex from '@stylexjs/stylex';
import {
  BOT_CLIENT_COMMANDS,
  type BotActionSpec,
  type BotCardKind,
  type BotInboxAttachment,
  type SessionId,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { conversation } from '@/components/ai-gui/conversation.tokens.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  Pencil,
  Play,
  Sparkles,
} from 'lucide-react';
import { Tooltip } from '@/ui/armed-overlays';
import { useEffect, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import type { ResolvedBotAction, ResolvedBotProactiveCard } from './bot-action-engine';
import { BotAttachmentList } from './bot-attachment-list';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const COLLAPSE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const SUCCESS_FILM = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const ACCENT_FILM = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const INSET_FOCUS_RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;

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
    gap: space[2],
    width: '100%',
    minWidth: 0,
  },
  listGroup: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    minWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    overflow: 'hidden',
  },
  listRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    minWidth: 0,
    paddingBlock: 10,
    paddingInline: space[3],
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    boxShadow: { default: 'none', ':focus-visible': INSET_FOCUS_RING },
    outlineStyle: 'none',
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  listRowSeparated: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  listRowStatic: {
    cursor: 'default',
    backgroundColor: 'transparent',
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
    width: 26,
    height: 26,
    borderRadius: radius.small,
    cornerShape: corner.round,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.secondaryLabel,
  },
  listLeadPrimary: {
    backgroundColor: ACCENT_FILM,
    boxShadow: 'none',
    color: colors.accent,
  },
  listLeadCompleted: {
    backgroundColor: SUCCESS_FILM,
    boxShadow: 'none',
    color: colors.success,
  },
  listBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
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
    color: colors.label,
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
    transitionProperty: 'color, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  listTrailPrimary: {
    color: colors.accent,
  },
  listFooterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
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
  spec: BotActionSpec;
  phase: 'sending' | 'settled';
};

export function shouldBotActionCollapseCard(spec: BotActionSpec, cardKind: BotCardKind): boolean {
  if (spec.intent.kind === 'client_command') {
    if (spec.intent.command === BOT_CLIENT_COMMANDS.panelOpen) {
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

function wrapChipTooltip(key: string, tooltipText: string | null, button: ReactElement) {
  if (!tooltipText) return button;
  return (
    <Tooltip.Root key={key}>
      <Tooltip.Trigger delay={300} render={button} />
      <Tooltip.Content side="top">{tooltipText}</Tooltip.Content>
    </Tooltip.Root>
  );
}

/**
 * The choices under a coordinator decision. Inline in the stream they are
 * quick-reply chips: the recommended choice is the ink button with its static
 * description underneath, and hovering or focusing other choices shows their
 * description in a portalled tooltip so the row height never shifts. The
 * Needs-You island lists them as full rows with their descriptions.
 */
export function BotDecisionOptionsList({
  actions,
  inFlightId,
  onSelectAction,
  onCustomReply,
  onSkipForNow,
  layout = 'chips',
}: {
  actions: readonly ResolvedBotAction[];
  inFlightId?: string | null;
  onSelectAction?: (action: BotActionSpec) => void;
  onCustomReply?: () => void;
  onSkipForNow?: () => void;
  layout?: DecisionOptionsLayout;
}) {
  const { t } = useTranslation();
  const busyAny = Boolean(inFlightId);
  const skipLabel = t('bot.card.skipForNow', 'Not now');
  const customReplyLabel = t('bot.card.customReply', 'Custom reply');
  const customReplyHint = t(
    'bot.card.customReplyHint',
    'Quote this message and type your own reply in the input box.'
  );

  const resolveState = (resolved: ResolvedBotAction) => {
    const { spec, liveState } = resolved;
    const isBusy = inFlightId === spec.id || liveState === 'running';
    const isCompleted = liveState === 'completed';
    const isDisabled = liveState === 'disabled' || !onSelectAction;
    const interactive = !isBusy && !isCompleted && !isDisabled && !busyAny;
    const isPrimary = spec.tone === 'primary' && liveState === 'ready';
    return { isBusy, isCompleted, interactive, isPrimary };
  };

  if (layout === 'chips') {
    const defaultHinted =
      actions.find((item) => item.spec.tone === 'primary' && item.liveState === 'ready') ?? null;
    const defaultHintText =
      defaultHinted?.spec.description ?? defaultHinted?.statusBadgeLabel ?? null;
    const customTooltipText =
      !busyAny && customReplyHint !== defaultHintText ? customReplyHint : null;
    return (
      <div {...stylex.props(styles.chipsStack)} data-bot-action-bar="">
        <Tooltip.Provider>
          <div {...stylex.props(styles.chipsRow)}>
            {actions.map((resolved) => {
              const { spec, liveState, statusBadgeLabel } = resolved;
              const { isBusy, isCompleted, interactive, isPrimary } = resolveState(resolved);
              const isButtonDisabled = !interactive && !isBusy && !isCompleted;
              const rawHint = spec.description ?? statusBadgeLabel ?? null;
              const tooltipText =
                !isButtonDisabled && rawHint && rawHint !== defaultHintText ? rawHint : null;
              return wrapChipTooltip(
                spec.id,
                tooltipText,
                <Button
                  key={spec.id}
                  size="small"
                  shape="pill"
                  variant={isPrimary ? 'primary' : 'secondary'}
                  tone={spec.tone === 'danger' ? 'destructive' : 'neutral'}
                  disabled={isButtonDisabled}
                  aria-disabled={!interactive || undefined}
                  title={isButtonDisabled && rawHint ? rawHint : undefined}
                  data-coordinator-action-id={spec.id}
                  data-coordinator-action-state={isBusy ? 'running' : liveState}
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
            {onCustomReply
              ? wrapChipTooltip(
                  'custom-reply',
                  customTooltipText,
                  <Button
                    key="custom-reply"
                    size="small"
                    shape="pill"
                    variant="secondary"
                    disabled={busyAny}
                    title={busyAny ? customReplyHint : undefined}
                    data-coordinator-card-custom-reply=""
                    onClick={(event) => {
                      event.stopPropagation();
                      if (busyAny) return;
                      onCustomReply();
                    }}
                  >
                    <span {...stylex.props(styles.chipInner)}>
                      <Pencil size={12} aria-hidden="true" {...stylex.props(styles.iconSlot)} />
                      <span {...stylex.props(styles.chipLabel)}>{customReplyLabel}</span>
                    </span>
                  </Button>
                )
              : null}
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
        </Tooltip.Provider>
        {defaultHintText ? <div {...stylex.props(styles.chipHint)}>{defaultHintText}</div> : null}
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.listStack)} data-bot-action-bar="">
      {actions.length > 0 ? (
        <div {...stylex.props(styles.listGroup)}>
          {actions.map((resolved, index) => {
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
                  index > 0 && styles.listRowSeparated,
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
                      <Badge tone="running">{t('bot.card.recommended', 'Recommended')}</Badge>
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
        </div>
      ) : null}
      {onSkipForNow ? (
        <div {...stylex.props(styles.listFooterRow)}>
          <Button
            size="small"
            variant="ghost"
            disabled={busyAny}
            data-coordinator-card-dismiss=""
            onClick={(event) => {
              event.stopPropagation();
              if (busyAny) return;
              onSkipForNow();
            }}
          >
            <Clock size={13} aria-hidden="true" />
            {skipLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Quick replies beneath a coordinator bubble. Never repeats the bubble's prose
 * when attached to one (`hasBubbleBody`); once a choice is made it settles into
 * a one-line receipt, and the whole receipt toggles the options back open.
 */
export function BotProactiveCard({
  card,
  hasBubbleBody = true,
  superseded = false,
  attachments,
  sessionId,
  onOpenLink,
  onExecuteAction,
  onCustomReply,
  onDismiss,
}: {
  card: ResolvedBotProactiveCard;
  hasBubbleBody?: boolean;
  superseded?: boolean;
  attachments?: readonly BotInboxAttachment[];
  sessionId?: SessionId;
  onOpenLink?: (href: string, label?: string) => boolean;
  onExecuteAction?: (action: BotActionSpec) => Promise<void> | void;
  onCustomReply?: () => void;
  onDismiss?: () => Promise<void> | void;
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
          ? t('bot.card.statusSending', 'Sending…')
          : isRunning
            ? t('bot.board.working', 'In progress')
            : (matched?.statusBadgeLabel ?? t('bot.card.statusSelected', 'Selected')),
        actionTitle: optimisticChoice.spec.label,
      };
    }
    if (card.chosenAction) {
      const isRunning = card.chosenAction.liveState === 'running';
      return {
        isBusy: isRunning,
        isMuted: false,
        statusLabel: isRunning
          ? t('bot.board.working', 'In progress')
          : (card.chosenAction.statusBadgeLabel ?? t('bot.card.statusSelected', 'Selected')),
        actionTitle: card.chosenAction.spec.label,
      };
    }
    if (card.customFeedbackSummary) {
      return {
        isBusy: false,
        isMuted: false,
        statusLabel: t('bot.card.statusFeedbackSent', 'Replied'),
        actionTitle: card.customFeedbackSummary,
      };
    }
    if (isCardDismissed) {
      return {
        isBusy: false,
        isMuted: true,
        statusLabel: t('bot.card.statusSkipped', 'Skipped'),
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

  const handleActionClick = (spec: BotActionSpec) => {
    if (!onExecuteAction) return;
    setInFlightId(spec.id);
    const collapses = shouldBotActionCollapseCard(spec, card.kind);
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
    Promise.resolve(onDismiss?.()).catch(() => {
      setOptimisticDismissed(false);
    });
  };

  const toggleLabel = isCollapsed
    ? t('bot.card.expandDetails', 'Show options')
    : t('bot.card.collapseDetails', 'Collapse options');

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
                {attachments?.length && sessionId ? (
                  <BotAttachmentList
                    attachments={attachments}
                    sessionId={sessionId}
                    onOpenLink={onOpenLink}
                  />
                ) : null}
                <BotDecisionOptionsList
                  actions={card.actions}
                  inFlightId={inFlightId}
                  onSelectAction={onExecuteAction ? handleActionClick : undefined}
                  onCustomReply={onCustomReply}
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
