import * as stylex from '@stylexjs/stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { themeColors } from '../style/theme-colors.stylex';
import { WINDOW_DRAG_REGION_CLASS } from '@/ui/window-drag-region';
import { cn } from '@lody/views/lib/cn';
import { sidebar } from './sidebar.tokens.stylex';

const RAIL_WIDTH = 56;
/** The macOS window buttons end at x=76. With no list beside it, the rail holds all three. */
const RAIL_WIDTH_WITH_WINDOW_CONTROLS = 84;

export function getNavigationRailWidth(holdsWindowControls: boolean): number {
  return holdsWindowControls ? RAIL_WIDTH_WITH_WINDOW_CONTROLS : RAIL_WIDTH;
}

export type NavigationRailItem = {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  /** `current` is the page on screen; `source` is the list beside a page that has none. */
  readonly state?: 'current' | 'source';
  readonly badge?: number;
  readonly onClick?: () => void;
  readonly onPointerEnter?: () => void;
  readonly onFocus?: () => void;
};

/**
 * The first level of desktop navigation: the two lists, then the pages that
 * stand on their own. It stays while the list beside it is collapsed.
 */
export function NavigationRail({
  sections,
  pages,
  windowControlsInset = false,
  wrapPage = (_id, button) => button,
}: {
  sections: readonly NavigationRailItem[];
  pages: readonly NavigationRailItem[];
  /** Leaves the first row to the macOS window buttons. */
  windowControlsInset?: boolean;
  wrapPage?: (id: string, button: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <nav
      aria-label={t('sidebar.rail.label', 'Main navigation')}
      data-navigation-rail=""
      {...stylex.props(styles.rail)}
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
          <RailButton key={item.id} item={item} />
        ))}
      </div>
      {pages.length > 0 ? (
        <>
          <div role="separator" {...stylex.props(styles.divider)} />
          <div {...stylex.props(styles.group)}>
            {pages.map((item) => (
              <div key={item.id}>{wrapPage(item.id, <RailButton item={item} />)}</div>
            ))}
          </div>
        </>
      ) : null}
    </nav>
  );
}

function RailButton({ item }: { item: NavigationRailItem }) {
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
            onPointerEnter={item.onPointerEnter}
            onFocus={item.onFocus}
            {...stylex.props(
              styles.button,
              item.state === 'current' && styles.current,
              item.state === 'source' && styles.source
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
      <Tooltip.Content side="right" sideOffset={6}>
        {item.label}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

const styles = stylex.create({
  rail: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    // Entries keep their place while the layout widens the rail.
    alignItems: 'flex-start',
    boxSizing: 'border-box',
    flexShrink: 0,
    minWidth: RAIL_WIDTH,
    paddingLeft: 8,
    height: '100%',
    userSelect: 'none',
    backgroundColor: themeColors.sidebar,
    color: themeColors.sidebarForeground,
  },
  top: { width: '100%', height: 8, flexShrink: 0 },
  topInset: { height: 44 },
  group: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: space[1] },
  divider: {
    width: 24,
    height: 1,
    flexShrink: 0,
    marginBlock: space[2],
    marginLeft: 8,
    backgroundColor: 'hsl(var(--sidebar-border) / 1)',
  },
  button: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 40,
    height: 36,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': sidebar.hoverFill },
    color: { default: sidebar.mutedText, ':hover': sidebar.rowText },
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
  },
  current: {
    backgroundColor: sidebar.selectedFill,
    backgroundImage: sidebar.selectedImage,
    color: sidebar.selectedText,
  },
  source: {
    color: sidebar.rowText,
    boxShadow: {
      default: 'inset 0 0 0 1px hsl(var(--sidebar-border) / 1)',
      ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))',
    },
  },
  badge: {
    position: 'absolute',
    top: 0,
    right: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 16,
    height: 16,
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
