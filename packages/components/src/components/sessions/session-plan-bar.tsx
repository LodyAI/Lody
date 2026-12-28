import { useCallback, useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, Circle } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import type { SessionPlanEntry } from '@lody/shared';

import { CarbonInProgress } from '@/components/icons/carbon-in-progress';
import { Collapsible } from '@lody/ui/collapsible';
import { colors } from '@lody/ui/tokens/colors.stylex';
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
import { withClassName } from '@/lib/stylex';

const MARK = '14px';
const MARK_GAP = space[2];

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    paddingInline: space[1.5],
    paddingBlock: space[1],
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground} 55%, transparent)`,
    boxShadow: `inset 0 0 0 1px ${colors.separator}`,
    borderRadius: radius.large,
    cornerShape: corner.shape,
  },
  trigger: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    minHeight: control.small,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    margin: 0,
    paddingInline: space[1.5],
    paddingBlock: space[1],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': colors.hoverFill },
    },
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    userSelect: 'none',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  triggerStatic: {
    cursor: 'default',
    backgroundColor: 'transparent',
  },
  summaryRow: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    alignItems: 'center',
    gap: MARK_GAP,
  },
  summaryText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    letterSpacing: text.controlTracking,
    color: colors.label,
  },
  summaryMuted: {
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  summaryDot: {
    color: colors.tertiaryLabel,
    fontWeight: 400,
  },
  countRow: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1.5],
  },
  count: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  chevron: {
    width: MARK,
    height: MARK,
    flexShrink: 0,
    color: colors.tertiaryLabel,
    transform: 'rotate(0deg)',
    transitionProperty: 'transform, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  chevronOpen: {
    transform: 'rotate(180deg)',
  },
  panelBody: {
    paddingTop: space[1],
  },
  list: {
    margin: 0,
    paddingTop: space[1.5],
    paddingBottom: '2px',
    paddingInline: 0,
    listStyleType: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  entry: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: MARK_GAP,
    paddingInline: space[1.5],
    paddingBlock: '3px',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  entryBody: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
  },
  entryText: {
    overflowWrap: 'anywhere',
    textWrap: 'pretty',
    color: colors.label,
    fontWeight: 400,
  },
  entryTextActive: {
    fontWeight: 500,
  },
  entryTextCompleted: {
    color: colors.secondaryLabel,
  },
  mark: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: MARK,
    height: text.subheadlineLeading,
  },
  glyph: {
    width: MARK,
    height: MARK,
    flexShrink: 0,
  },
  markCompleted: { color: colors.success },
  markInProgress: { color: colors.accent },
  markPending: { color: colors.tertiaryLabel },
});

type SessionPlanBarProps = {
  entries?: SessionPlanEntry[] | null;
  defaultOpen?: boolean;
  /** Controlled open state (overrides defaultOpen). */
  open?: boolean;
  /** Callback when the user toggles open/closed (controlled mode). */
  onOpenChange?: (open: boolean) => void;
  className?: string;
};

type PlanStatus = SessionPlanEntry['status'];

const emptyEntries: SessionPlanEntry[] = [];

const planStatusLabel = (t: TFunction, status: PlanStatus): string => {
  switch (status) {
    case 'completed':
      return t('codexMessage.plan.status.completed', 'Completed');
    case 'in_progress':
      return t('codexMessage.plan.status.in_progress', 'In progress');
    case 'pending':
    default:
      return t('codexMessage.plan.status.pending', 'Pending');
  }
};

const PlanStatusIcon = ({ status, label }: { status: PlanStatus; label?: string }) => {
  const toneStyle =
    status === 'completed'
      ? styles.markCompleted
      : status === 'in_progress'
        ? styles.markInProgress
        : styles.markPending;
  const Glyph =
    status === 'completed' ? CheckCircle2 : status === 'in_progress' ? CarbonInProgress : Circle;

  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      {...stylex.props(styles.mark, toneStyle)}
    >
      <Glyph aria-hidden="true" {...stylex.props(styles.glyph)} />
    </span>
  );
};

const pickSummaryEntry = (entries: SessionPlanEntry[]): SessionPlanEntry | null => {
  if (!entries.length) return null;
  return (
    entries.find((entry) => entry.status === 'in_progress') ??
    entries.find((entry) => entry.status === 'pending') ??
    entries[entries.length - 1] ??
    null
  );
};

export const SessionPlanBar = ({
  entries,
  defaultOpen = false,
  open,
  onOpenChange,
  className,
}: SessionPlanBarProps) => {
  const { t } = useTranslation();
  const safeEntries = entries ?? emptyEntries;
  const isControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = isControlled ? open : uncontrolledOpen;
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange]
  );

  const summary = useMemo(() => pickSummaryEntry(safeEntries), [safeEntries]);
  const completedCount = useMemo(
    () => safeEntries.filter((entry) => entry.status === 'completed').length,
    [safeEntries]
  );
  const totalCount = safeEntries.length;

  if (totalCount === 0) {
    return (
      <div
        data-session-plan-bar=""
        data-plan-open="false"
        {...withClassName(stylex.props(styles.root), className)}
      >
        <div {...stylex.props(styles.trigger, styles.triggerStatic)}>
          <div {...stylex.props(styles.summaryRow)}>
            <PlanStatusIcon status="pending" />
            <span {...stylex.props(styles.summaryText, styles.summaryMuted)}>
              {t('codexMessage.plan.empty', 'Plan cleared')}
            </span>
          </div>
        </div>
      </div>
    );
  }

  const allCompleted = completedCount === totalCount;
  const headerStatus: PlanStatus = allCompleted ? 'completed' : (summary?.status ?? 'pending');
  const planTitle = t('sessions.plan.title', 'Plan');
  const summaryTitle = !isOpen && !allCompleted && summary ? summary.content : undefined;

  return (
    <Collapsible.Root open={isOpen} onOpenChange={handleOpenChange}>
      <div
        data-session-plan-bar=""
        data-plan-open={isOpen ? 'true' : 'false'}
        {...withClassName(stylex.props(styles.root), className)}
      >
        <Collapsible.Trigger render={<button type="button" {...stylex.props(styles.trigger)} />}>
          <div {...stylex.props(styles.summaryRow)}>
            <PlanStatusIcon status={headerStatus} />
            <span title={summaryTitle} {...stylex.props(styles.summaryText)}>
              {isOpen ? (
                planTitle
              ) : allCompleted ? (
                <>
                  {planTitle}
                  <span aria-hidden="true" {...stylex.props(styles.summaryDot)}>
                    {' · '}
                  </span>
                  <span {...stylex.props(styles.summaryMuted)}>
                    {planStatusLabel(t, 'completed')}
                  </span>
                </>
              ) : summary ? (
                <>
                  <span {...stylex.props(styles.summaryMuted)}>
                    {planStatusLabel(t, summary.status)}
                  </span>
                  <span aria-hidden="true" {...stylex.props(styles.summaryDot)}>
                    {' · '}
                  </span>
                  {summary.content}
                </>
              ) : (
                planTitle
              )}
            </span>
          </div>
          <div {...stylex.props(styles.countRow)}>
            <span {...stylex.props(styles.count)}>
              {completedCount}/{totalCount}
            </span>
            <ChevronDown
              aria-hidden="true"
              {...stylex.props(styles.chevron, isOpen && styles.chevronOpen)}
            />
          </div>
        </Collapsible.Trigger>
        <Collapsible.Panel>
          {/* Spacing and top rule stay inside the panel so Base UI measures height accurately. */}
          <div {...stylex.props(styles.panelBody)}>
            <ul {...stylex.props(styles.list)}>
              {safeEntries.map((entry, index) => (
                <li
                  key={`${index}-${entry.content}`}
                  data-plan-status={entry.status}
                  {...stylex.props(styles.entry)}
                >
                  <PlanStatusIcon status={entry.status} label={planStatusLabel(t, entry.status)} />
                  <div {...stylex.props(styles.entryBody)}>
                    <span
                      {...stylex.props(
                        styles.entryText,
                        entry.status === 'in_progress' && styles.entryTextActive,
                        entry.status === 'completed' && styles.entryTextCompleted
                      )}
                    >
                      {entry.content}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </Collapsible.Panel>
      </div>
    </Collapsible.Root>
  );
};

export default SessionPlanBar;
