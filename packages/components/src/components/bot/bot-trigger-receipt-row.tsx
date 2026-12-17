import * as stylex from '@stylexjs/stylex';
import type { BotActionSpec, BotTriggerReceiptMeta, SessionId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { AlertCircle, ChevronDown, ChevronRight, ExternalLink, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '@/lib/native-browser';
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
  detailText: {
    margin: 0,
    fontSize: textScale.footnoteSize,
    lineHeight: 1.55,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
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
  cardBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: 10,
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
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
  cardActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space['1.5'],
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
  const isNeedsDecision = meta.outcome === 'needs_decision';
  const isFailed = meta.outcome === 'failed';
  const hasExpandable = Boolean(
    meta.detailMarkdown?.trim() || meta.externalRefs?.length || meta.card
  );
  const [expanded, setExpanded] = useState(isNeedsDecision || isFailed);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [chosenActionId, setChosenActionId] = useState<string | null>(null);

  const handleInspect = () => {
    if (onOpenTask) {
      onOpenTask(meta.contextSessionId);
    } else if (onNavigateSession) {
      onNavigateSession({ sessionId: meta.contextSessionId });
    }
  };

  const handleRunAction = async (action: BotActionSpec) => {
    if (!botConversation?.onExecuteBubbleAction || busyActionId) return;
    setBusyActionId(action.id);
    try {
      await botConversation.onExecuteBubbleAction({
        turnId,
        bubbleId: meta.receiptId,
        action,
        bubbleBody: meta.detailMarkdown ?? meta.summary,
      });
      setChosenActionId(action.id);
    } finally {
      setBusyActionId(null);
    }
  };

  return (
    <div
      data-testid={`bot-trigger-receipt-${meta.receiptId}`}
      data-bot-trigger-receipt-outcome={meta.outcome}
      {...stylex.props(
        styles.card,
        isNeedsDecision && styles.cardNeedsDecision,
        isFailed && styles.cardFailed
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
          {isNeedsDecision ? (
            <span {...stylex.props(styles.badge, styles.badgeNeedsDecision)}>
              <Sparkles size={10} aria-hidden="true" />
              {t('bot.triggers.receipt.needsDecision', 'Needs you')}
            </span>
          ) : isFailed ? (
            <span {...stylex.props(styles.badge, styles.badgeFailed)}>
              <AlertCircle size={10} aria-hidden="true" />
              {t('bot.triggers.status.error', 'Error')}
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
          {meta.detailMarkdown ? (
            <p {...stylex.props(styles.detailText)}>{meta.detailMarkdown}</p>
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

          {meta.card ? (
            <div {...stylex.props(styles.cardBox)}>
              {meta.card.title ? (
                <span {...stylex.props(styles.cardTitle)}>{meta.card.title}</span>
              ) : null}
              {meta.card.summary ? (
                <span {...stylex.props(styles.cardSummary)}>{meta.card.summary}</span>
              ) : null}
              {meta.card.actions.length > 0 ? (
                <div {...stylex.props(styles.cardActions)}>
                  {meta.card.actions.map((action) => {
                    const isChosen = chosenActionId === action.id;
                    return (
                      <Button
                        key={action.id}
                        size="mini"
                        variant={action.tone === 'primary' ? 'primary' : 'secondary'}
                        disabled={Boolean(busyActionId) || Boolean(chosenActionId)}
                        onClick={() => void handleRunAction(action)}
                      >
                        {isChosen
                          ? t('bot.card.statusSelected', 'Selected')
                          : busyActionId === action.id
                            ? t('bot.card.statusSending', 'Sending…')
                            : action.label}
                      </Button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
