import * as stylex from '@stylexjs/stylex';
import { ChevronRight } from 'lucide-react';
import { Fragment, useContext, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { TodayMobileContext, todayOutline } from './outline.stylex';

const styles = stylex.create({
  crumbs: {
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    minWidth: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    userSelect: 'none',
  },
  link: {
    minWidth: 0,
    maxWidth: 180,
    flexShrink: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingInline: space[1],
    paddingBlock: 2,
    borderWidth: 0,
    borderRadius: radius.mini,
    background: { default: 'none', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    font: 'inherit',
    cursor: 'pointer',
  },
  first: { flexShrink: 0 },
  current: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingInline: space[1],
    color: colors.label,
  },
  separator: { flexShrink: 0, width: 12, height: 12, color: colors.tertiaryLabel },
  more: { flexShrink: 0, color: colors.tertiaryLabel, paddingInline: space[1] },
  // Mobile: one line that scrolls sideways instead of clipping every label, its
  // first label on the page gutter and the current node scrolled into view.
  // It bleeds across the page gutter, so it scrolls edge to edge.
  crumbsMobile: {
    gap: space[1],
    overflowX: 'auto',
    scrollbarWidth: 'none',
    marginInline: `calc(-1 * ${todayOutline.mobilePage})`,
    paddingInline: todayOutline.mobilePage,
    paddingTop: space[2],
    fontSize: text.footnoteSize,
    lineHeight: '32px',
    '::-webkit-scrollbar': { display: 'none' },
  },
  linkMobile: {
    maxWidth: 'none',
    flexShrink: 0,
    overflow: 'visible',
    paddingInline: 0,
    paddingBlock: 0,
    lineHeight: 'inherit',
    background: 'none',
  },
  currentMobile: { flexShrink: 0, overflow: 'visible', paddingInline: 0 },
  moreMobile: { paddingInline: space[1], marginInline: `calc(-1 * ${space[1]})` },
});

export type TodayCrumb = { key: string; label: string; onSelect?: () => void };

/**
 * Where the focus view is: "Daily notes › date › ancestors", each part a way
 * back. Middle ancestors fold into "…" so the first and the nearest two stay.
 * Behavior: specs/today-outline.md (Focus view).
 */
export function TodayBreadcrumb(props: {
  crumbs: readonly TodayCrumb[];
  /** When provided (mobile Focus view), tapping the folded "…" opens an ancestor picker. */
  onOpenEllipsis?: () => void;
}) {
  const { t } = useTranslation();
  const { onOpenEllipsis } = props;
  const mobile = useContext(TodayMobileContext);
  const navRef = useRef<HTMLElement | null>(null);
  // On mobile the hero title right below names the current node: crumbs list only the way back.
  const crumbs =
    mobile && props.crumbs.length > 1 && !props.crumbs.at(-1)?.onSelect
      ? props.crumbs.slice(0, -1)
      : props.crumbs;
  const folded = crumbs.length > 5;
  const shown = folded ? [...crumbs.slice(0, 2), null, ...crumbs.slice(-2)] : crumbs;
  const lastKey = crumbs.at(-1)?.key;
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (mobile && nav) nav.scrollLeft = nav.scrollWidth;
  }, [mobile, lastKey]);
  return (
    <nav
      ref={navRef}
      aria-label={t('today.breadcrumb', 'Location')}
      {...stylex.props(styles.crumbs, mobile && styles.crumbsMobile)}
    >
      {shown.map((crumb, index) => (
        <Fragment key={crumb?.key ?? 'more'}>
          {index > 0 ? <ChevronRight aria-hidden {...stylex.props(styles.separator)} /> : null}
          {crumb === null ? (
            onOpenEllipsis ? (
              <button
                type="button"
                aria-label={t('today.breadcrumb', 'Location')}
                {...stylex.props(styles.link, styles.more, mobile && styles.moreMobile)}
                onClick={onOpenEllipsis}
              >
                …
              </button>
            ) : (
              <span {...stylex.props(styles.more)}>…</span>
            )
          ) : crumb.onSelect ? (
            <button
              type="button"
              title={crumb.label}
              {...stylex.props(
                styles.link,
                index === 0 && styles.first,
                mobile && styles.linkMobile
              )}
              onClick={crumb.onSelect}
            >
              {crumb.label}
            </button>
          ) : (
            <span
              {...stylex.props(styles.current, mobile && styles.currentMobile)}
              aria-current="page"
              title={crumb.label}
            >
              {crumb.label}
            </span>
          )}
        </Fragment>
      ))}
    </nav>
  );
}
