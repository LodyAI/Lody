import * as stylex from '@stylexjs/stylex';
import type { BotBlockerCategory, BotBlockerImpact, BotBlockerSeverity } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { AlertCircle, AlertTriangle, ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface BotReportBlockerNoticeMeta {
  readonly blockerId?: string;
  readonly headline?: string;
  readonly category?: BotBlockerCategory;
  readonly impact?: BotBlockerImpact;
  readonly severity?: BotBlockerSeverity;
  readonly details?: string;
  readonly recommendedAction?: string;
  readonly tags?: readonly string[];
  readonly notifyUser?: boolean;
  readonly vmFailure?: boolean;
  readonly createdAt?: number;
}

const DANGER_BG = `color-mix(in oklab, transparent, ${colors.destructive} 8%)`;
const DANGER_BORDER = `color-mix(in oklab, transparent, ${colors.destructive} 36%)`;
const WARNING_BG = `color-mix(in oklab, transparent, ${colors.warning} 8%)`;
const WARNING_BORDER = `color-mix(in oklab, transparent, ${colors.warning} 36%)`;

const styles = stylex.create({
  prominentCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingBlock: 10,
    paddingInline: space[3],
    borderWidth: 1,
    borderStyle: 'solid',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    maxWidth: 560,
    minWidth: 0,
  },
  hardCard: {
    backgroundColor: DANGER_BG,
    borderColor: DANGER_BORDER,
  },
  softCard: {
    backgroundColor: WARNING_BG,
    borderColor: WARNING_BORDER,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  hardIcon: {
    color: colors.destructive,
    flexShrink: 0,
    marginTop: 2,
  },
  softIcon: {
    color: colors.warning,
    flexShrink: 0,
    marginTop: 2,
  },
  mutedIcon: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  headline: {
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  metaRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  tag: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 1,
    paddingInline: 6,
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    fontSize: textScale.captionSize,
    color: colors.secondaryLabel,
  },
  detailsToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    cursor: 'pointer',
    alignSelf: 'flex-start',
  },
  detailsBox: {
    margin: 0,
    padding: space[2],
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  actionLine: {
    margin: 0,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.label,
  },
  inlineRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  inlineButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    paddingBlock: 2,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    cursor: 'pointer',
    textAlign: 'left',
  },
  inlineStatic: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

const formatCategoryLabel = (category?: BotBlockerCategory): string => {
  switch (category) {
    case 'session_environment':
      return 'Session environment';
    case 'organization_environment':
      return 'Workspace environment';
    case 'agent_runtime':
      return 'Agent runtime';
    default:
      return 'Environment';
  }
};

export function BotReportBlockerCard({ meta }: { readonly meta: BotReportBlockerNoticeMeta }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const headline = meta.headline?.trim();
  if (!headline) return null;

  const impact: BotBlockerImpact = meta.impact ?? 'soft_blocked';
  const isHard = impact === 'hard_blocked';
  const isProminent = isHard || (impact === 'soft_blocked' && meta.notifyUser === true);
  const hasDetails = Boolean(meta.details?.trim() || meta.recommendedAction?.trim());

  if (!isProminent) {
    return (
      <div {...stylex.props(styles.inlineRow)} data-bot-blocker-impact={impact}>
        {hasDetails ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            {...stylex.props(styles.inlineButton)}
          >
            <Wrench size={13} {...stylex.props(styles.mutedIcon)} aria-hidden="true" />
            <span>{headline}</span>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <div {...stylex.props(styles.inlineStatic)}>
            <Wrench size={13} {...stylex.props(styles.mutedIcon)} aria-hidden="true" />
            <span>{headline}</span>
          </div>
        )}
        {expanded && hasDetails ? (
          <div {...stylex.props(styles.detailsBox)}>
            {meta.details ? <div>{meta.details}</div> : null}
            {meta.recommendedAction ? (
              <p {...stylex.props(styles.actionLine)}>
                {t('bot.blocker.recommendedAction', 'Next step: {{action}}', {
                  action: meta.recommendedAction,
                })}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      role="status"
      data-bot-blocker-impact={impact}
      {...stylex.props(styles.prominentCard, isHard ? styles.hardCard : styles.softCard)}
    >
      <div {...stylex.props(styles.headerRow)}>
        <div {...stylex.props(styles.titleGroup)}>
          {isHard ? (
            <AlertCircle size={15} {...stylex.props(styles.hardIcon)} aria-hidden="true" />
          ) : (
            <AlertTriangle size={15} {...stylex.props(styles.softIcon)} aria-hidden="true" />
          )}
          <span {...stylex.props(styles.headline)}>{headline}</span>
        </div>
      </div>

      <div {...stylex.props(styles.metaRow)}>
        <span>{formatCategoryLabel(meta.category)}</span>
        {meta.vmFailure ? (
          <span {...stylex.props(styles.tag)}>
            {t('bot.blocker.runtimeRecoveryTag', 'Runtime failure · restart host/session if stuck')}
          </span>
        ) : null}
        {(meta.tags ?? []).map((tag) => (
          <span key={tag} {...stylex.props(styles.tag)}>
            {tag}
          </span>
        ))}
      </div>

      {meta.recommendedAction ? (
        <p {...stylex.props(styles.actionLine)}>{meta.recommendedAction}</p>
      ) : null}

      {meta.details ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            {...stylex.props(styles.detailsToggle)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            {expanded
              ? t('bot.blocker.hideDetails', 'Hide details')
              : t('bot.blocker.showDetails', 'Show details')}
          </button>
          {expanded ? <pre {...stylex.props(styles.detailsBox)}>{meta.details}</pre> : null}
        </>
      ) : null}
    </div>
  );
}
