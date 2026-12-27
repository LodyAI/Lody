import type React from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { cn } from '../lib/cn';
import {
  parsePullRequestUrl,
  resolveGitHostPresentationFromUrl,
  type PrDisplayStatus,
} from './git-host-presentation';
import {
  themeDuration,
  themeEasing,
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../tokens/theme-scale.stylex';

export type PullRequestBadgeSize = 'sm' | 'md';

export type SessionPullRequestView = {
  url: string;
  number?: number;
  status?: PrDisplayStatus;
  title?: string;
};

const styles = stylex.create({
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    fontWeight: themeFontWeight.normal,
    fontVariantNumeric: 'tabular-nums',
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--foreground) / 1) 6%, transparent)',
      '@media (hover: hover)': {
        ':hover': 'color-mix(in oklab, hsl(var(--foreground) / 1) 10%, transparent)',
      },
    },
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke, opacity, box-shadow, transform, translate, scale, rotate, filter',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  badgeSm: {
    paddingInline: themeSpace[1.5],
    paddingBlock: themeSpace[0.5],
    fontSize: '11px',
  },
  badgeMd: {
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[1],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
  },
  iconSm: { width: themeSpace[3], height: themeSpace[3] },
  iconMd: { width: themeSpace[3.5], height: themeSpace[3.5] },
});

export type PullRequestBadgeProps = {
  pr: SessionPullRequestView;
  size?: PullRequestBadgeSize;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  iconXstyle?: stylex.StyleXStyles;
  onClick?: React.MouseEventHandler<HTMLAnchorElement>;
  onOpenTab?: () => void;
};

export const PullRequestBadge = ({
  pr,
  size = 'md',
  className,
  xstyle,
  iconXstyle,
  onClick,
  onOpenTab,
}: PullRequestBadgeProps) => {
  const { t } = useTranslation();
  const presentation = resolveGitHostPresentationFromUrl(pr.url);
  const statusMeta = presentation.getStatusVisual(pr.status ?? 'open');
  const Icon = statusMeta.icon;
  const prNumber = pr.number ?? parsePullRequestUrl(pr.url)?.number;
  const prLabel = prNumber ? presentation.formatNumber(prNumber) : presentation.shortLabel;
  const statusLabel = t(statusMeta.labelKey, statusMeta.labelFallback);

  const badgeProps = stylex.props(
    styles.badge,
    size === 'sm' ? styles.badgeSm : styles.badgeMd,
    statusMeta.iconXstyle,
    xstyle
  );
  const iconProps = stylex.props(size === 'sm' ? styles.iconSm : styles.iconMd, iconXstyle);

  const sharedClassName = cn(badgeProps.className, className);

  const content = (
    <>
      <Icon {...iconProps} strokeWidth={2.25} />
      <span>{prLabel}</span>
    </>
  );

  if (onOpenTab) {
    return (
      <button
        type="button"
        {...badgeProps}
        className={sharedClassName}
        title={`${statusLabel} ${prLabel}`}
        onClick={onOpenTab}
      >
        {content}
      </button>
    );
  }

  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      {...badgeProps}
      className={sharedClassName}
      title={`${statusLabel} ${prLabel}`}
      onClick={onClick}
    >
      {content}
    </a>
  );
};
