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
/** The macOS window buttons end at x=76; the rail holds all three. */
const RAIL_WIDTH_WITH_WINDOW_CONTROLS = 84;

export function getNavigationRailWidth(windowControls: boolean): number {
  return windowControls ? RAIL_WIDTH_WITH_WINDOW_CONTROLS : RAIL_WIDTH;
}

export type NavigationRailItem = {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  /** `current` is the page on screen; `source` is the list beside a page that has none. */
  readonly state?: 'current' | 'source';
  readonly badge?: number;
  readonly onClick?: () => void;
};

/**
 * The first level of desktop navigation: the two lists, then the pages that
 * stand on their own. It stays while the list beside it is collapsed.
 */
export function NavigationRail({
  workspaceControl,
  sections,
  pages,
  footer,
  windowControlsInset = false,
  wrapPage = (_id, button) => button,
}: {
  workspaceControl: ReactNode;
  sections: readonly NavigationRailItem[];
  pages: readonly NavigationRailItem[];
  footer: ReactNode;
  /** Holds the macOS window buttons: a wider rail that leaves them the first row. */
  windowControlsInset?: boolean;
  wrapPage?: (id: string, button: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <nav
      aria-label={t('sidebar.rail.label', 'Main navigation')}
      data-navigation-rail=""
      {...stylex.props(styles.rail, windowControlsInset && styles.railWithWindowControls)}
    >
      <div
        aria-hidden="true"
        className={cn(
          stylex.props(styles.top, windowControlsInset && styles.topInset).className,
          WINDOW_DRAG_REGION_CLASS
        )}
      />
      {workspaceControl}
      <div {...stylex.props(styles.group, styles.sections)}>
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
      <div {...stylex.props(styles.spacer)} />
      <div {...stylex.props(styles.group, styles.footer)}>{footer}</div>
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
    alignItems: 'center',
    flexShrink: 0,
    width: RAIL_WIDTH,
    height: '100%',
    userSelect: 'none',
    backgroundColor: themeColors.sidebar,
    color: themeColors.sidebarForeground,
  },
  /** Centers the column under the middle window button (x=46). */
  railWithWindowControls: {
    boxSizing: 'border-box',
    width: RAIL_WIDTH_WITH_WINDOW_CONTROLS,
    paddingLeft: 8,
  },
  top: { width: '100%', height: 8, flexShrink: 0 },
  topInset: { height: 44 },
  group: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: space[1] },
  sections: { marginTop: space[3] },
  spacer: { flexGrow: 1, minHeight: space[2] },
  footer: { paddingBottom: space[2] },
  divider: {
    width: 24,
    height: 1,
    flexShrink: 0,
    marginBlock: space[2],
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
