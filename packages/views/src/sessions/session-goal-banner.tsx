import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type SVGProps,
} from 'react';
import { ChevronDown, Clock, Pause, Play, Target, X } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import * as stylex from '@stylexjs/stylex';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { formatDurationCompact, getDurationUnitLabels } from '../lib/format-duration';
import { observeResizeOnAnimationFrame } from '../lib/resize-observer';
import {
  getGoalStatusPresentation,
  isSessionGoalCleared,
  isSessionGoalResumable,
  sanitizeGoalObjective,
  type SessionGoalCommand,
  type SessionGoalView,
} from './session-goal-status';
import { themeColors } from '../tokens/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontSize,
  themeFontWeight,
  themeRadius,
  themeSpace,
} from '../tokens/theme-scale.stylex';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const styles = stylex.create({
  actionSuccess: {
    borderColor: 'color-mix(in oklab, hsl(var(--status-success) / 1) 40%, transparent)',
    backgroundColor: {
      default: buttonTokens.secondaryBackground,
      ':hover': {
        default: null,
        '@media (hover: hover)':
          'color-mix(in oklab, hsl(var(--status-success) / 1) 10%, transparent)',
      },
    },
  },
  banner: {
    position: 'relative',
    zIndex: 10,
    width: '100%',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
  },
  bannerDimmed: {
    opacity: {
      default: 0.75,
      '@media (hover: hover)': { ':hover': 1 },
    },
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1],
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[1.5],
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
  },
  headerStart: {
    display: 'flex',
    minWidth: 0,
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[2],
    rowGap: themeSpace[1],
  },
  targetGlyph: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
  },
  label: {
    fontSize: '11px',
    fontWeight: themeFontWeight.semibold,
    textTransform: 'uppercase',
    letterSpacing: '0.025em',
  },
  metrics: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[2],
    rowGap: themeSpace[0.5],
    fontSize: '11px',
    color: themeColors.mutedForeground,
  },
  metric: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 1,
  },
  clockGlyph: {
    position: 'relative',
    top: '-1px',
    width: themeSpace[3],
    height: themeSpace[3],
  },
  metricValue: { fontVariantNumeric: 'tabular-nums' },
  actions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  actionGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
  },
  objectiveRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    alignItems: 'flex-start',
    gap: themeSpace[2],
    paddingInline: themeSpace[1],
    paddingBlock: themeSpace[0.5],
  },
  objectiveRowExpandable: {
    cursor: 'pointer',
    borderRadius: themeRadius.xs,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--background) / 0.4)' },
    },
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  objective: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    fontSize: themeFontSize.sm,
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.375,
  },
  objectiveExpanded: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
  },
  objectiveCollapsed: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  objectiveCleared: {
    color: themeColors.mutedForeground,
    textDecorationLine: 'line-through',
  },
  objectiveActive: { color: themeColors.foreground },
  chevron: {
    marginTop: themeSpace[0.5],
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.mutedForeground,
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  chevronOpen: { rotate: '180deg' },
});

export type SessionGoalBannerCommandHandler = (
  command: SessionGoalCommand,
  goal: SessionGoalView
) => void;

export interface SessionGoalBannerProps {
  goal: SessionGoalView | null | undefined;
  commands?: readonly SessionGoalCommand[];
  pendingCommand?: SessionGoalCommand | null;
  onGoalCommand?: SessionGoalBannerCommandHandler;
  onDismiss?: (goal: SessionGoalView) => void;
  isMobile?: boolean;
  dimAtRest?: boolean;
}

type ActionIcon = ComponentType<SVGProps<SVGSVGElement> & { className?: string }>;

interface GoalActionButtonProps {
  icon: ActionIcon;
  label: string;
  onClick: () => void;
  disabled: boolean;
  loading: boolean;
  tone?: 'default' | 'success' | 'danger';
}

export const GoalActionButton = ({
  icon: Icon,
  label,
  onClick,
  disabled,
  loading,
  tone = 'default',
}: GoalActionButtonProps) => {
  return (
    <Button
      type="button"
      variant="secondary"
      size="small"
      disabled={disabled}
      onClick={onClick}
      labelColor={
        tone === 'success'
          ? 'hsl(var(--status-success) / 1)'
          : tone === 'danger'
            ? 'hsl(var(--destructive) / 1)'
            : undefined
      }
      xstyle={tone === 'success' ? styles.actionSuccess : undefined}
    >
      {loading ? (
        <Spinner diameter="calc(var(--spacing) * 3.5)" aria-hidden="true" />
      ) : (
        <Icon {...stylex.props(styles.actionGlyph)} aria-hidden="true" />
      )}
      <span>{label}</span>
    </Button>
  );
};

export const formatTokensCompact = (value: number): string => {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const trim = (input: string) => input.replace(/\.0$/, '');

  if (abs >= 1_000_000) {
    const scaled = abs / 1_000_000;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${sign}${trim(scaled.toFixed(digits))}M`;
  }
  if (abs >= 1_000) {
    const scaled = abs / 1_000;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${sign}${trim(scaled.toFixed(digits))}K`;
  }
  return `${sign}${Math.round(abs)}`;
};

export const SessionGoalBanner = memo(function SessionGoalBanner({
  goal,
  commands,
  pendingCommand,
  onGoalCommand,
  onDismiss,
  isMobile = false,
  dimAtRest = !isMobile,
}: SessionGoalBannerProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [overflowsCollapsed, setOverflowsCollapsed] = useState(false);
  const objectiveRef = useRef<HTMLSpanElement>(null);

  const objective = goal ? sanitizeGoalObjective(goal.objective) : '';

  useIsomorphicLayoutEffect(() => {
    if (expanded) return undefined;
    const el = objectiveRef.current;
    if (!el) return undefined;

    const measure = () => {
      if (!el.isConnected) return;
      setOverflowsCollapsed(el.scrollWidth - el.clientWidth > 1);
    };
    measure();

    return observeResizeOnAnimationFrame(el, () => measure());
  }, [objective, expanded]);

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const handleObjectiveKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setExpanded((prev) => !prev);
    }
  }, []);

  if (!goal) return null;
  if (!objective) return null;

  const meta = getGoalStatusPresentation(goal.status);
  const statusLabel = t(meta.labelKey, meta.fallbackLabel);
  const isPending = pendingCommand != null;
  const isCleared = isSessionGoalCleared(goal);
  const showPause =
    goal.status === 'active' && commands?.includes('pause') === true && onGoalCommand != null;
  const showResume =
    isSessionGoalResumable(goal) && commands?.includes('resume') === true && onGoalCommand != null;
  const showClear = !isCleared && commands?.includes('clear') === true && onGoalCommand != null;
  const showDismiss = isCleared && onDismiss != null;

  const triggerCommand = (command: SessionGoalCommand) => {
    if (isPending) return;
    onGoalCommand?.(command, goal);
  };

  const durationUnitLabels = getDurationUnitLabels(t);
  const tokensUsed = Math.max(0, Math.floor(goal.tokensUsed ?? 0));
  const tokenBudget =
    typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0
      ? Math.floor(goal.tokenBudget)
      : null;
  const timeUsedMs = Math.max(0, Math.floor((goal.timeUsedSeconds ?? 0) * 1000));
  const timeLabel = timeUsedMs > 0 ? formatDurationCompact(timeUsedMs, durationUnitLabels) : '';
  const showTokens = tokensUsed > 0 || tokenBudget != null;
  const tokensLabel = showTokens
    ? tokenBudget != null
      ? t('sessions.goal.metrics.tokensValueWithBudget', 'tokens: {{used}} / {{budget}}', {
          used: formatTokensCompact(tokensUsed),
          budget: formatTokensCompact(tokenBudget),
        })
      : t('sessions.goal.metrics.tokensValue', 'tokens: {{used}}', {
          used: formatTokensCompact(tokensUsed),
        })
    : '';
  const tokensA11yLabel =
    tokenBudget != null
      ? t('sessions.goal.metrics.tokensWithBudget', '{{used}} of {{budget}} tokens used', {
          used: tokensUsed.toLocaleString(),
          budget: tokenBudget.toLocaleString(),
        })
      : t('sessions.goal.metrics.tokens', '{{used}} tokens used', {
          used: tokensUsed.toLocaleString(),
        });
  const showMetrics = timeLabel.length > 0 || showTokens;

  const isExpandable = overflowsCollapsed || expanded;
  const expandLabel = expanded
    ? t('sessions.goal.banner.collapseObjective', 'Collapse goal objective')
    : t('sessions.goal.banner.expandObjective', 'Expand goal objective');

  const bannerProps = stylex.props(
    styles.banner,
    dimAtRest && styles.bannerDimmed,
    meta.surfaceStyle,
    meta.borderStyle
  );
  const objectiveRowProps = stylex.props(
    styles.objectiveRow,
    isExpandable && styles.objectiveRowExpandable
  );
  const objectiveProps = stylex.props(
    styles.objective,
    expanded ? styles.objectiveExpanded : styles.objectiveCollapsed,
    isCleared ? styles.objectiveCleared : styles.objectiveActive
  );
  const chevronProps = stylex.props(styles.chevron, expanded && styles.chevronOpen);
  const targetGlyphProps = stylex.props(styles.targetGlyph, meta.textStyle);
  const labelProps = stylex.props(styles.label, meta.textStyle);

  return (
    <div {...bannerProps} role="status" aria-label={statusLabel}>
      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.headerRow)}>
          <div {...stylex.props(styles.headerStart)}>
            <Target {...targetGlyphProps} aria-hidden="true" />
            <span {...labelProps}>{t('sessions.goal.banner.label', 'Goal')}</span>
            {showMetrics ? (
              <div
                {...stylex.props(styles.metrics)}
                aria-label={t('sessions.goal.metrics.label', 'Goal usage')}
              >
                {timeLabel ? (
                  <span
                    {...stylex.props(styles.metric)}
                    title={t('sessions.goal.metrics.elapsed', 'Elapsed time')}
                  >
                    <Clock {...stylex.props(styles.clockGlyph)} aria-hidden="true" />
                    <span>{timeLabel}</span>
                  </span>
                ) : null}
                {showTokens ? (
                  <span
                    {...stylex.props(styles.metricValue)}
                    title={tokensA11yLabel}
                    aria-label={tokensA11yLabel}
                  >
                    {tokensLabel}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          <div {...stylex.props(styles.actions)}>
            {showPause ? (
              <GoalActionButton
                icon={Pause}
                label={t('sessions.goal.actions.pause', 'Pause')}
                onClick={() => triggerCommand('pause')}
                disabled={isPending}
                loading={pendingCommand === 'pause'}
              />
            ) : null}
            {showResume ? (
              <GoalActionButton
                icon={Play}
                label={t('sessions.goal.actions.resume', 'Resume')}
                onClick={() => triggerCommand('resume')}
                disabled={isPending}
                loading={pendingCommand === 'resume'}
                tone="success"
              />
            ) : null}
            {showClear ? (
              <GoalActionButton
                icon={X}
                label={t('sessions.goal.actions.clear', 'Clear')}
                onClick={() => triggerCommand('clear')}
                disabled={isPending}
                loading={pendingCommand === 'clear'}
                tone="danger"
              />
            ) : null}
            {showDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="small"
                icon
                onClick={() => onDismiss(goal)}
                aria-label={t('sessions.goal.actions.dismiss', 'Dismiss goal banner')}
                title={t('sessions.goal.actions.dismiss', 'Dismiss goal banner')}
              >
                <X {...stylex.props(styles.actionGlyph)} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>

        <div
          {...(isExpandable
            ? {
                role: 'button',
                tabIndex: 0,
                onClick: toggleExpanded,
                onKeyDown: handleObjectiveKeyDown,
                'aria-expanded': expanded,
                'aria-label': expandLabel,
                title: !expanded ? objective : undefined,
              }
            : {
                title: objective,
                'aria-label': t('sessions.goal.banner.objective', 'Goal objective'),
              })}
          {...objectiveRowProps}
        >
          <span ref={objectiveRef} {...objectiveProps}>
            {objective}
          </span>
          {isExpandable ? <ChevronDown aria-hidden="true" {...chevronProps} /> : null}
        </div>
      </div>
    </div>
  );
});

SessionGoalBanner.displayName = 'SessionGoalBanner';
