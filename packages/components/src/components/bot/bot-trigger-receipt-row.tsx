import * as stylex from '@stylexjs/stylex';
import type { BotActionSpec, BotTriggerReceiptMeta, SessionId } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Sparkles,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MarkdownBlock } from '@/components/ai-gui/view';
import { openExternalUrl } from '@/lib/native-browser';
import { BotProactiveCard } from './bot-action-bar';
import { resolveBotProactiveCard } from './bot-action-engine';
import { useBotConversation } from './bot-conversation';
import { isSafeExternalUrl } from './bot-task-board-model';
import { ConnectorBrandLogo } from './connector-brand-logo';

const WARNING_SOFT = `color-mix(in oklab, transparent, ${colors.warning} 14%)`;
const WARNING_BORDER = `color-mix(in oklab, transparent, ${colors.warning} 45%)`;
const DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 14%)`;
const DANGER_BORDER = `color-mix(in oklab, transparent, ${colors.destructive} 45%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 6%)`;

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    overflow: 'hidden',
  },
  cardNeedsDecision: {
    borderColor: WARNING_BORDER,
    backgroundColor: WARNING_SOFT,
  },
  cardFailed: {
    borderColor: DANGER_BORDER,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: 10,
    minWidth: 0,
  },
  toggleBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flex: '1 1 auto',
    minWidth: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    padding: 0,
    cursor: 'pointer',
    textAlign: 'left',
    color: colors.label,
  },
  iconBox: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    flexShrink: 0,
  },
  titleText: {
    fontSize: textScale.footnoteSize,
    fontWeight: 600,
    color: colors.label,
    flexShrink: 0,
    maxWidth: 180,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  sep: {
    fontSize: textScale.footnoteSize,
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  summaryText: {
    fontSize: textScale.footnoteSize,
    color: colors.secondaryLabel,
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    paddingBlock: 1,
    paddingInline: space['1.5'],
    borderRadius: radius.full,
    fontSize: textScale.captionSize,
    fontWeight: 500,
    flexShrink: 0,
  },
  badgeNeedsDecision: {
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
  },
  badgeFailed: {
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
  },
  badgeMuted: {
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  actionsRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  inspectBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
    paddingBlock: 2,
    paddingInline: space['1.5'],
    fontSize: textScale.captionSize,
    fontWeight: 500,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
  },
  chevron: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  expandedBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  detailMarkdown: {
    minWidth: 0,
    fontSize: textScale.footnoteSize,
    color: colors.label,
  },
  deliveryErrorBanner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space['1.5'],
    paddingBlock: space['1.5'],
    paddingInline: space[2],
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: DANGER_BORDER,
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
    fontSize: textScale.captionSize,
    lineHeight: 1.45,
    wordBreak: 'break-word',
  },
  deliveryErrorIcon: {
    flexShrink: 0,
    marginTop: 2,
  },
  refsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space['1.5'],
  },
  refChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: space[2],
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: textScale.captionSize,
    maxWidth: 280,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  refChipInteractive: {
    backgroundColor: { default: colors.secondaryBackground, ':hover': SUBTLE_HOVER },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
  },
  cardSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space['1.5'],
    paddingTop: space[1],
  },
  cardHeader: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  cardTitle: {
    fontSize: textScale.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },
  cardSummary: {
    fontSize: textScale.footnoteSize,
    color: colors.secondaryLabel,
  },
});

export function BotTriggerReceiptRow({
  meta,
  turnId,
  onOpenTask,
  onNavigateSession,
}: {
  meta: BotTriggerReceiptMeta;
  turnId: string;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: (target: { sessionId: SessionId }) => void;
}) {
  const { t } = useTranslation();
  const botConversation = useBotConversation();
  const resolvedCard = useMemo(
    () =>
      meta.card
        ? resolveBotProactiveCard({
            entry: { card: meta.card, actionResolutions: meta.actionResolutions },
            tasksById: botConversation?.tasks ?? new Map(),
            supportedCommands: botConversation?.supportedActionCommands,
            translate: (key, fallback, options) =>
              String(t(key as never, { defaultValue: fallback, ...options } as never)),
          })
        : null,
    [
      botConversation?.supportedActionCommands,
      botConversation?.tasks,
      meta.actionResolutions,
      meta.card,
      t,
    ]
  );
  const [optimisticDismissed, setOptimisticDismissed] = useState(false);
  const isDismissed = Boolean(resolvedCard?.isDismissed || optimisticDismissed);
  const isChosen = Boolean(resolvedCard?.chosenAction || resolvedCard?.customFeedbackSummary);
  const isCardResolved = isDismissed || isChosen;
  const isNeedsDecision = meta.outcome === 'needs_decision' && !isCardResolved;
  const isFailed = meta.outcome === 'failed';
  const hasDeliveryError = Boolean(meta.deliveryError?.trim());
  const hasExpandable = Boolean(
    meta.detailMarkdown?.trim() || meta.externalRefs?.length || resolvedCard || hasDeliveryError
  );
  const [expanded, setExpanded] = useState(() => isNeedsDecision || isFailed || hasDeliveryError);

  const handleInspect = () => {
    if (onOpenTask) {
      onOpenTask(meta.contextSessionId);
    } else if (onNavigateSession) {
      onNavigateSession({ sessionId: meta.contextSessionId });
    }
  };

  const handleRunAction = async (action: BotActionSpec) => {
    if (!botConversation?.onExecuteBubbleAction) return;
    await botConversation.onExecuteBubbleAction({
      turnId,
      bubbleId: meta.receiptId,
      action,
      bubbleBody: meta.detailMarkdown ?? meta.summary,
    });
  };

  const handleDismiss = async () => {
    if (!botConversation?.onDismissBubbleCard) return;
    setOptimisticDismissed(true);
    setExpanded(false);
    try {
      await botConversation.onDismissBubbleCard({
        turnId,
        bubbleId: meta.receiptId,
      });
    } catch (error) {
      setOptimisticDismissed(false);
      setExpanded(true);
      throw error;
    }
  };

  return (
    <div
      data-testid={`bot-trigger-receipt-${meta.receiptId}`}
      data-bot-trigger-receipt-outcome={meta.outcome}
      data-bot-trigger-receipt-dismissed={isDismissed ? '' : undefined}
      {...stylex.props(
        styles.card,
        isNeedsDecision && styles.cardNeedsDecision,
        (isFailed || hasDeliveryError) && styles.cardFailed
      )}
    >
      <div {...stylex.props(styles.headerRow)}>
        <button
          type="button"
          onClick={() => {
            if (hasExpandable) setExpanded((prev) => !prev);
          }}
          aria-expanded={hasExpandable ? expanded : undefined}
          {...stylex.props(styles.toggleBtn)}
        >
          <span {...stylex.props(styles.iconBox)}>
            <ConnectorBrandLogo pluginId={meta.pluginId} size={13} />
          </span>
          <span {...stylex.props(styles.titleText)}>{meta.triggerTitle}</span>
          <span aria-hidden="true" {...stylex.props(styles.sep)}>
            ·
          </span>
          <span {...stylex.props(styles.summaryText)}>{meta.summary}</span>
          {isFailed ? (
            <span {...stylex.props(styles.badge, styles.badgeFailed)}>
              <AlertCircle size={10} aria-hidden="true" />
              {t('bot.triggers.status.error', 'Error')}
            </span>
          ) : hasDeliveryError ? (
            <span {...stylex.props(styles.badge, styles.badgeFailed)}>
              <AlertCircle size={10} aria-hidden="true" />
              {t('bot.triggers.receipt.deliveryFailed', 'Delivery failed')}
            </span>
          ) : isNeedsDecision ? (
            <span {...stylex.props(styles.badge, styles.badgeNeedsDecision)}>
              <Sparkles size={10} aria-hidden="true" />
              {t('bot.triggers.receipt.needsDecision', 'Needs you')}
            </span>
          ) : isDismissed ? (
            <span {...stylex.props(styles.badge, styles.badgeMuted)}>
              <Clock size={10} aria-hidden="true" />
              {t('bot.card.statusSkipped', 'Skipped')}
            </span>
          ) : isChosen ? (
            <span {...stylex.props(styles.badge, styles.badgeMuted)}>
              <Check size={10} aria-hidden="true" />
              {t('bot.card.statusSelected', 'Selected')}
            </span>
          ) : null}
          {hasExpandable ? (
            expanded ? (
              <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.chevron)} />
            ) : (
              <ChevronRight size={13} aria-hidden="true" {...stylex.props(styles.chevron)} />
            )
          ) : null}
        </button>

        <div {...stylex.props(styles.actionsRight)}>
          <button
            type="button"
            onClick={handleInspect}
            data-bot-trigger-receipt-inspect={meta.contextSessionId}
            {...stylex.props(styles.inspectBtn)}
          >
            <span>{t('bot.triggers.receipt.inspect', 'Details')}</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      {expanded && hasExpandable ? (
        <div {...stylex.props(styles.expandedBody)}>
          {hasDeliveryError ? (
            <div {...stylex.props(styles.deliveryErrorBanner)}>
              <AlertCircle
                size={13}
                aria-hidden="true"
                {...stylex.props(styles.deliveryErrorIcon)}
              />
              <span>
                {t(
                  'bot.triggers.receipt.deliveryFallback',
                  'External delivery failed — shown here instead: {{error}}',
                  { error: meta.deliveryError }
                )}
              </span>
            </div>
          ) : null}

          {meta.detailMarkdown?.trim() ? (
            <div {...stylex.props(styles.detailMarkdown)}>
              <MarkdownBlock text={meta.detailMarkdown} isStreaming={false} />
            </div>
          ) : null}

          {meta.externalRefs && meta.externalRefs.length > 0 ? (
            <div {...stylex.props(styles.refsRow)}>
              {meta.externalRefs.map((ref) =>
                isSafeExternalUrl(ref.uri) ? (
                  <button
                    key={ref.uri}
                    type="button"
                    onClick={() => void openExternalUrl(ref.uri)}
                    {...stylex.props(styles.refChip, styles.refChipInteractive)}
                  >
                    <ExternalLink size={10} aria-hidden="true" />
                    <span>{ref.label || ref.uri}</span>
                  </button>
                ) : (
                  <span key={ref.uri} {...stylex.props(styles.refChip)}>
                    <span>{ref.label || ref.uri}</span>
                  </span>
                )
              )}
            </div>
          ) : null}

          {resolvedCard ? (
            <div {...stylex.props(styles.cardSection)}>
              {!isCardResolved && (resolvedCard.title || resolvedCard.summary) ? (
                <div {...stylex.props(styles.cardHeader)}>
                  {resolvedCard.title ? (
                    <span {...stylex.props(styles.cardTitle)}>{resolvedCard.title}</span>
                  ) : null}
                  {resolvedCard.summary ? (
                    <span {...stylex.props(styles.cardSummary)}>{resolvedCard.summary}</span>
                  ) : null}
                </div>
              ) : null}
              <BotProactiveCard
                card={resolvedCard}
                hasBubbleBody
                onExecuteAction={
                  botConversation?.onExecuteBubbleAction ? handleRunAction : undefined
                }
                onDismiss={botConversation?.onDismissBubbleCard ? handleDismiss : undefined}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
