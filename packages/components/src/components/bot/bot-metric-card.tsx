import * as stylex from '@stylexjs/stylex';
import {
  getSessionRoomId,
  type BotBudgetCycle,
  type BotMetricCadence,
  type BotMetricDirection,
  type SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { ArrowRight, Check, DollarSign, TrendingDown, TrendingUp } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { toast } from '@/lib/toast';

export interface BotMetricCardNoticeMeta {
  readonly metricId?: string;
  readonly cardId?: string;
  readonly metricName?: string;
  readonly unit?: string;
  readonly direction?: BotMetricDirection;
  readonly target?: number;
  readonly cadence?: BotMetricCadence;
  readonly info?: string;
  readonly value?: number;
  readonly state?: 'pending' | 'tracking' | 'dismissed';
}

export interface BotBudgetProposalNoticeMeta {
  readonly budgetId?: string;
  readonly cardId?: string;
  readonly revision?: number;
  readonly budgetUsd?: number;
  readonly budgetTokens?: number;
  readonly cycle?: BotBudgetCycle;
  readonly reason?: string;
  readonly state?: 'pending' | 'approved' | 'declined' | 'superseded';
}

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 10%)`;
const SUCCESS_SOFT = `color-mix(in oklab, transparent, ${colors.success} 12%)`;

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 12,
    paddingInline: space[3],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    maxWidth: 460,
    minWidth: 0,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
  },
  titleGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  title: {
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  cadencePill: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 2,
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  statusBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: 8,
    borderRadius: radius.full,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
  },
  statusPending: {
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
  },
  statusApproved: {
    backgroundColor: SUCCESS_SOFT,
    color: colors.success,
  },
  statusNeutral: {
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
  },
  valueBox: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    paddingBlock: space[2],
    paddingInline: 10,
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    fontVariantNumeric: 'tabular-nums',
  },
  valuePrimary: {
    fontSize: '16px',
    lineHeight: '22px',
    fontWeight: 600,
    color: colors.label,
  },
  valueMuted: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
  description: {
    margin: 0,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  inputGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
    gap: space[2],
  },
  inputCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  inputLabel: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  actionsRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingTop: 2,
  },
  iconAccent: {
    color: colors.accent,
    flexShrink: 0,
  },
  iconMuted: {
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
});

const formatMetricValue = (value: number, unit?: string): string => {
  const formatted = Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/\.?0+$/, '');
  return unit ? `${formatted} ${unit}` : formatted;
};

const formatCadence = (cadence?: BotMetricCadence): string => {
  switch (cadence) {
    case 'hourly':
      return 'Updates hourly';
    case 'weekly':
      return 'Updates weekly';
    default:
      return 'Updates daily';
  }
};

const formatCycle = (cycle?: BotBudgetCycle): string => {
  switch (cycle) {
    case 'weekly':
      return 'Weekly';
    case 'total':
      return 'Lifetime';
    default:
      return 'Monthly';
  }
};

export function BotMetricProposalCard({
  meta,
  sessionId,
}: {
  readonly meta: BotMetricCardNoticeMeta;
  readonly sessionId: SessionId;
}) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const { cards } = useBotInboxCards({ enabled: true });
  const [optimisticState, setOptimisticState] = useState<'tracking' | 'dismissed' | null>(null);

  const liveCard = meta.cardId ? cards[meta.cardId] : undefined;

  const resolvedState: 'pending' | 'tracking' | 'dismissed' = useMemo(() => {
    if (liveCard) {
      if (liveCard.status === 'resolved') {
        return liveCard.resolution?.optionId === 'dismiss' ? 'dismissed' : 'tracking';
      }
      if (liveCard.status === 'closed') return 'dismissed';
    }
    if (optimisticState) return optimisticState;
    return meta.state ?? 'pending';
  }, [liveCard, meta.state, optimisticState]);

  const metricName = meta.metricName?.trim();
  if (!metricName) return null;

  const canAct = Boolean(
    resolvedState === 'pending' && meta.cardId && workspaceId && sessionMeta?.machineId
  );

  const handleAnswer = (answer: 'track' | 'dismiss') => {
    if (!canAct || !meta.cardId || !workspaceId || !sessionMeta?.machineId) return;
    setOptimisticState(answer === 'track' ? 'tracking' : 'dismissed');
    void sendBotInboxAction({
      machineId: sessionMeta.machineId,
      workspaceId,
      sessionId,
      action:
        answer === 'track'
          ? { cardId: meta.cardId, kind: 'resolve', optionId: 'track' }
          : { cardId: meta.cardId, kind: 'dismiss' },
    }).then((result) => {
      if (!result.ok) {
        setOptimisticState(null);
        toast.error(
          result.error || t('bot.metric.actionFailed', 'Could not update metric proposal')
        );
      }
    });
  };

  const DirectionIcon = meta.direction === 'lower_is_better' ? TrendingDown : TrendingUp;

  return (
    <div {...stylex.props(styles.card)} data-bot-metric-card={meta.metricId ?? ''}>
      <div {...stylex.props(styles.headerRow)}>
        <div {...stylex.props(styles.titleGroup)}>
          <DirectionIcon size={15} {...stylex.props(styles.iconAccent)} aria-hidden="true" />
          <span {...stylex.props(styles.title)}>{metricName}</span>
        </div>
        <span {...stylex.props(styles.cadencePill)}>{formatCadence(meta.cadence)}</span>
      </div>

      <div {...stylex.props(styles.valueBox)}>
        {typeof meta.value === 'number' ? (
          <>
            <span {...stylex.props(styles.valueMuted)}>
              {formatMetricValue(meta.value, meta.unit)}
            </span>
            {typeof meta.target === 'number' ? (
              <>
                <ArrowRight size={14} {...stylex.props(styles.iconMuted)} aria-hidden="true" />
                <span {...stylex.props(styles.valuePrimary)}>
                  {formatMetricValue(meta.target, meta.unit)}
                </span>
              </>
            ) : null}
          </>
        ) : (
          <>
            <span {...stylex.props(styles.valueMuted)}>
              {t('bot.metric.measuringBaseline', 'Measuring baseline…')}
            </span>
            {typeof meta.target === 'number' ? (
              <>
                <ArrowRight size={14} {...stylex.props(styles.iconMuted)} aria-hidden="true" />
                <span {...stylex.props(styles.valuePrimary)}>
                  {formatMetricValue(meta.target, meta.unit)}
                </span>
              </>
            ) : null}
          </>
        )}
      </div>

      {meta.info ? <p {...stylex.props(styles.description)}>{meta.info}</p> : null}

      {resolvedState === 'pending' ? (
        <div {...stylex.props(styles.actionsRow)}>
          <Button
            size="mini"
            variant="ghost"
            disabled={!canAct}
            onClick={() => handleAnswer('dismiss')}
          >
            {t('bot.metric.dismiss', 'Dismiss')}
          </Button>
          <Button
            size="mini"
            variant="primary"
            disabled={!canAct}
            onClick={() => handleAnswer('track')}
          >
            {t('bot.metric.track', 'Track metric')}
          </Button>
        </div>
      ) : (
        <div>
          <span
            {...stylex.props(
              styles.statusBadge,
              resolvedState === 'tracking' ? styles.statusApproved : styles.statusNeutral
            )}
          >
            {resolvedState === 'tracking' ? <Check size={12} aria-hidden="true" /> : null}
            {resolvedState === 'tracking'
              ? t('bot.metric.tracking', 'Tracking')
              : t('bot.metric.dismissed', 'Dismissed')}
          </span>
        </div>
      )}
    </div>
  );
}

export function BotBudgetProposalCard({
  meta,
  sessionId,
}: {
  readonly meta: BotBudgetProposalNoticeMeta;
  readonly sessionId: SessionId;
}) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const { cards } = useBotInboxCards({ enabled: true });

  const [usdDraft, setUsdDraft] = useState(() =>
    typeof meta.budgetUsd === 'number' ? String(meta.budgetUsd) : ''
  );
  const [tokensDraft, setTokensDraft] = useState(() =>
    typeof meta.budgetTokens === 'number' ? String(meta.budgetTokens) : ''
  );
  const [optimisticState, setOptimisticState] = useState<'approved' | 'declined' | null>(null);

  const liveCard = meta.cardId ? cards[meta.cardId] : undefined;

  const resolvedState: 'pending' | 'approved' | 'declined' | 'superseded' = useMemo(() => {
    if (liveCard) {
      if (liveCard.status === 'closed' && liveCard.resolution?.settledBy === 'system') {
        return 'superseded';
      }
      if (liveCard.status === 'resolved') {
        return liveCard.resolution?.optionId === 'decline' ? 'declined' : 'approved';
      }
      if (liveCard.status === 'closed') return 'declined';
    }
    if (optimisticState) return optimisticState;
    return meta.state ?? 'pending';
  }, [liveCard, meta.state, optimisticState]);

  const parsedUsd = usdDraft.trim() ? Number(usdDraft) : undefined;
  const parsedTokens = tokensDraft.trim() ? Number(tokensDraft) : undefined;
  const hasValidCap =
    (parsedUsd !== undefined && Number.isFinite(parsedUsd) && parsedUsd > 0) ||
    (parsedTokens !== undefined && Number.isFinite(parsedTokens) && parsedTokens > 0);

  const canAct = Boolean(
    resolvedState === 'pending' && meta.cardId && workspaceId && sessionMeta?.machineId
  );

  const handleDecision = (approve: boolean) => {
    if (!canAct || !meta.cardId || !workspaceId || !sessionMeta?.machineId) return;
    if (approve && !hasValidCap) return;
    setOptimisticState(approve ? 'approved' : 'declined');
    const overrideNote = approve
      ? JSON.stringify({
          ...(parsedUsd !== undefined && Number.isFinite(parsedUsd) && parsedUsd > 0
            ? { budgetUsd: parsedUsd }
            : {}),
          ...(parsedTokens !== undefined && Number.isFinite(parsedTokens) && parsedTokens > 0
            ? { budgetTokens: Math.floor(parsedTokens) }
            : {}),
        })
      : undefined;
    void sendBotInboxAction({
      machineId: sessionMeta.machineId,
      workspaceId,
      sessionId,
      action: approve
        ? {
            cardId: meta.cardId,
            kind: 'resolve',
            optionId: 'approve',
            ...(overrideNote ? { note: overrideNote } : {}),
          }
        : { cardId: meta.cardId, kind: 'dismiss' },
    }).then((result) => {
      if (!result.ok) {
        setOptimisticState(null);
        toast.error(
          result.error || t('bot.budget.actionFailed', 'Could not update budget proposal')
        );
      }
    });
  };

  return (
    <div {...stylex.props(styles.card)} data-bot-budget-card={meta.budgetId ?? ''}>
      <div {...stylex.props(styles.headerRow)}>
        <div {...stylex.props(styles.titleGroup)}>
          <DollarSign size={15} {...stylex.props(styles.iconAccent)} aria-hidden="true" />
          <span {...stylex.props(styles.title)}>
            {t('bot.budget.title', 'Bot budget proposal')}
          </span>
        </div>
        <span {...stylex.props(styles.cadencePill)}>{formatCycle(meta.cycle)}</span>
      </div>

      {meta.reason ? <p {...stylex.props(styles.description)}>{meta.reason}</p> : null}

      <div {...stylex.props(styles.inputGrid)}>
        {meta.budgetUsd !== undefined || usdDraft ? (
          <div {...stylex.props(styles.inputCol)}>
            <span {...stylex.props(styles.inputLabel)}>
              {t('bot.budget.usdCapLabel', 'USD cap')}
            </span>
            <Input
              type="number"
              min="0.01"
              step="any"
              value={usdDraft}
              disabled={!canAct}
              onChange={(event) => setUsdDraft(event.target.value)}
            />
          </div>
        ) : null}
        {meta.budgetTokens !== undefined || tokensDraft ? (
          <div {...stylex.props(styles.inputCol)}>
            <span {...stylex.props(styles.inputLabel)}>
              {t('bot.budget.tokensCapLabel', 'Token cap')}
            </span>
            <Input
              type="number"
              min="1"
              step="1000"
              value={tokensDraft}
              disabled={!canAct}
              onChange={(event) => setTokensDraft(event.target.value)}
            />
          </div>
        ) : null}
      </div>

      {resolvedState === 'pending' ? (
        <div {...stylex.props(styles.actionsRow)}>
          <Button
            size="mini"
            variant="ghost"
            disabled={!canAct}
            onClick={() => handleDecision(false)}
          >
            {t('bot.budget.notNow', 'Not now')}
          </Button>
          <Button
            size="mini"
            variant="primary"
            disabled={!canAct || !hasValidCap}
            onClick={() => handleDecision(true)}
          >
            {t('bot.budget.approve', 'Approve budget')}
          </Button>
        </div>
      ) : (
        <div>
          <span
            {...stylex.props(
              styles.statusBadge,
              resolvedState === 'approved' ? styles.statusApproved : styles.statusNeutral
            )}
          >
            {resolvedState === 'approved' ? <Check size={12} aria-hidden="true" /> : null}
            {resolvedState === 'approved'
              ? t('bot.budget.approved', 'Budget approved')
              : resolvedState === 'superseded'
                ? t('bot.budget.superseded', 'Replaced by a newer proposal')
                : t('bot.budget.notApproved', 'Not approved')}
          </span>
        </div>
      )}
    </div>
  );
}
