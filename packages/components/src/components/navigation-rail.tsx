import * as stylex from '@stylexjs/stylex';
import { Kbd } from '@lody/ui/kbd';
import { Tooltip } from '@lody/ui/tooltip';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { themeSpace } from '../style/theme-scale.stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { WINDOW_DRAG_REGION_CLASS } from '@/ui/window-drag-region';
import { cn } from '@lody/views/lib/cn';
import { sidebar } from './sidebar.tokens.stylex';

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

export const NAVIGATION_RAIL_WIDTH = 58;

/**
 * Shared chrome plane for the left navigation rail: quietly deeper than
 * `--sidebar-background` (Linear/Feishu tonal separation, never harsh black).
 */
export const navigationRailChromeStyles = stylex.create({
  surface: {
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--sidebar-background)) 92%, hsl(var(--foreground)) 8%)',
      [DARK_SCOPE]: 'color-mix(in oklab, hsl(var(--sidebar-background)) 68%, hsl(0 0% 0%) 32%)',
    },
    color: themeColors.sidebarForeground,
  },
});

export type NavigationRailItem = {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string | null;
  readonly icon: ReactNode;
  /** `current` is the page on screen; `source` is the list beside a page that has none. */
  readonly state?: 'current' | 'source';
  readonly badge?: number;
  readonly onClick?: () => void;
};

/**
 * Narrow primary navigation rail along the left edge of the desktop window.
 * Holds top-level destinations at the top and utility controls (Search, Help,
 * Workspace menu) anchored to the bottom.
 */
export function NavigationRail({
  sections,
  pages,
  footer,
  windowControlsInset = false,
  wrapPage = (_id, button) => button,
}: {
  sections: readonly NavigationRailItem[];
  pages: readonly NavigationRailItem[];
  /** Utility controls anchored at the bottom of the rail (Search, Help, Workspace). */
  footer?: ReactNode;
  /** Start the navigation icons below the native macOS window buttons. */
  windowControlsInset?: boolean;
  wrapPage?: (id: string, button: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip.Provider delay={300}>
      <nav
        aria-label={t('sidebar.rail.label', 'Main navigation')}
        data-navigation-rail=""
        {...stylex.props(styles.rail, navigationRailChromeStyles.surface)}
      >
        <div
          aria-hidden="true"
          className={cn(
            stylex.props(styles.top, windowControlsInset && styles.topInset).className,
            WINDOW_DRAG_REGION_CLASS
          )}
        />
        <div {...stylex.props(styles.group)}>
          {sections.map((item) => (
            <NavigationRailButton key={item.id} item={item} />
          ))}
        </div>
        {pages.length > 0 ? (
          <>
            <div role="separator" {...stylex.props(styles.divider)} />
            <div {...stylex.props(styles.group)}>
              {pages.map((item) => (
                <div key={item.id}>{wrapPage(item.id, <NavigationRailButton item={item} />)}</div>
              ))}
            </div>
          </>
        ) : null}
        {footer ? <div {...stylex.props(styles.footer)}>{footer}</div> : null}
      </nav>
    </Tooltip.Provider>
  );
}

export function NavigationRailButton({ item }: { item: NavigationRailItem }) {
  const badge = item.badge && item.badge > 0 ? item.badge : null;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={300}
        render={
          <button
            type="button"
            aria-label={item.label}
            aria-current={item.state === 'current' ? 'page' : undefined}
            data-navigation-rail-item={item.id}
            data-navigation-rail-state={item.state}
            onClick={item.onClick}
            {...stylex.props(
              navigationRailButtonStyles.button,
              item.state === 'current' && navigationRailButtonStyles.current,
              item.state === 'source' && navigationRailButtonStyles.source
            )}
          >
            {item.icon}
            {badge ? (
              <span data-nav-unread-badge="" {...stylex.props(styles.badge)}>
                {badge > 99 ? '99+' : badge}
              </span>
            ) : null}
          </button>
        }
      />
      <Tooltip.Content side="right" sideOffset={8} xstyle={styles.tooltipRow}>
        <span>{item.label}</span>
        {item.shortcut ? <Kbd>{item.shortcut}</Kbd> : null}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

export const navigationRailButtonStyles = stylex.create({
  button: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: themeSpace[10],
    height: themeSpace[10],
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    cursor: 'pointer',
    backgroundColor: {
      default: 'transparent',
      ':hover': sidebar.hoverFill,
      ':is([aria-expanded="true"])': sidebar.hoverFill,
    },
    color: {
      default: sidebar.mutedText,
      ':hover': sidebar.rowText,
      ':is([aria-expanded="true"])': sidebar.rowText,
    },
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
    transitionProperty: 'background-color, color, transform',
    transitionDuration: '120ms',
    transform: { default: 'none', ':active': 'scale(0.96)' },
  },
  current: {
    backgroundColor: sidebar.selectedFill,
    backgroundImage: sidebar.selectedImage,
    color: sidebar.selectedText,
  },
  source: {
    color: sidebar.rowText,
    boxShadow: {
      default: 'inset 0 0 0 1px hsl(var(--sidebar-border) / 0.9)',
      ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))',
    },
  },
});

const styles = stylex.create({
  rail: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    boxSizing: 'border-box',
    flexShrink: 0,
    width: NAVIGATION_RAIL_WIDTH,
    height: '100%',
    paddingBottom: 10,
    userSelect: 'none',
  },
  top: { width: '100%', height: 10, flexShrink: 0 },
  topInset: {
    height: themeSpace[11],
    marginBottom: space[1.5],
  },
  group: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1.5],
  },
  divider: {
    width: themeSpace[5],
    height: 1,
    flexShrink: 0,
    marginBlock: space[3],
    backgroundColor: 'hsl(var(--sidebar-border) / 0.9)',
  },
  footer: {
    marginTop: 'auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1.5],
    paddingTop: space[2],
  },
  tooltipRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  badge: {
    position: 'absolute',
    top: -2,
    right: -2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 15,
    height: 15,
    paddingInline: 4,
    borderRadius: radius.full,
    backgroundColor: themeColors.primary,
    color: themeColors.primaryForeground,
    fontSize: text.captionSize,
    fontWeight: 600,
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
  },
});
