import * as stylex from '@stylexjs/stylex';
import { Kbd } from '@lody/ui/kbd';
import { Tooltip } from '@lody/ui/tooltip';
import { control, corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { CalendarDays, GitPullRequest, ListTodo, MessagesSquare, Search } from 'lucide-react';
import { LodyBotIcon, LodyBotOutlineIcon } from './bot/bot-icon-svg';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { themeSpace } from '../style/theme-scale.stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { WINDOW_DRAG_REGION_CLASS } from '@/ui/window-drag-region';
import { cn } from '@lody/views/lib/cn';
import { sidebar } from './sidebar.tokens.stylex';

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

export const NAVIGATION_RAIL_WIDTH = 66;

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
  readonly id: 'bot' | 'session' | 'today' | 'prs' | 'schedules' | 'search';
  readonly label: string;
  readonly shortcut?: string | null;
  /** `current` is the page on screen; `source` is the list beside a page that has none. */
  readonly state?: 'current' | 'source';
  readonly badge?: number;
  readonly onClick?: () => void;
  readonly onPointerEnter?: () => void;
  readonly onFocus?: () => void;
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
          {pages.map((item) => (
            <div key={item.id} {...stylex.props(styles.page)}>
              {wrapPage(item.id, <NavigationRailButton item={item} />)}
            </div>
          ))}
        </div>
        {footer ? <div {...stylex.props(styles.footer)}>{footer}</div> : null}
      </nav>
    </Tooltip.Provider>
  );
}

const outlineIcons = {
  bot: LodyBotOutlineIcon,
  session: MessagesSquare,
  today: CalendarDays,
  prs: GitPullRequest,
  schedules: ListTodo,
  search: Search,
};

function RailIcon({ id, filled }: { id: NavigationRailItem['id']; filled: boolean }) {
  const glyph = stylex.props(styles.glyph);
  if (!filled || id === 'search') {
    const Outline = outlineIcons[id];
    return <Outline {...glyph} strokeWidth={1.6} aria-hidden="true" />;
  }
  if (id === 'bot') return <LodyBotIcon {...glyph} />;

  // Keep the gaps between bubbles, calendar dates and open checkmark legible at rail size.
  return (
    <svg {...glyph} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {id === 'session' && (
        <path d="M1.5 4A2.5 2.5 0 0 1 4 1.5h8A2.5 2.5 0 0 1 14.5 4v5a2.5 2.5 0 0 1-2.5 2.5H6.25l-3.5 3.5A.75.75 0 0 1 1.5 14.5ZM16.5 8.5H20a2.5 2.5 0 0 1 2.5 2.5v10.5a.75.75 0 0 1-1.25.5l-3.5-3.5H12A2.5 2.5 0 0 1 9.5 16v-2.5H12A4.5 4.5 0 0 0 16.5 9Z" />
      )}
      {id === 'today' && (
        <path
          fillRule="evenodd"
          d="M7 3.5V2a1 1 0 0 1 2 0v1.5h6V2a1 1 0 0 1 2 0v1.5h2A2.5 2.5 0 0 1 21.5 6v3h-19V6A2.5 2.5 0 0 1 5 3.5ZM2.5 11h19v9a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 20ZM7 13.5h2v2H7zM11 13.5h2v2h-2zM15 13.5h2v2h-2zM7 17.5h2v2H7zM11 17.5h2v2h-2zM15 17.5h2v2h-2z"
        />
      )}
      {id === 'prs' && (
        <>
          <circle cx="6" cy="6" r="4" />
          <circle cx="18" cy="18" r="4" />
          <path
            d="M6 9v12M13 6h3a2 2 0 0 1 2 2v7"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </>
      )}
      {id === 'schedules' && (
        <>
          <rect x="2" y="4" width="8" height="8" rx="2" />
          <path
            d="m3 17 2 2 4-4M13 6h8m-8 6h8m-8 6h8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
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
            onPointerEnter={item.onPointerEnter}
            onFocus={item.onFocus}
            {...stylex.props(
              navigationRailButtonStyles.button,
              item.state === 'current' && navigationRailButtonStyles.current,
              item.state === 'source' && navigationRailButtonStyles.source
            )}
          >
            <RailIcon id={item.id} filled={item.state === 'current'} />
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
    width: control.large,
    height: control.large,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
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
    color: themeColors.sidebarPrimary,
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
  glyph: { width: themeSpace[5], height: themeSpace[5] },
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
  // The native buttons end at y=24. Keep 16px clear before the first action.
  topInset: { height: themeSpace[10] },
  group: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1.5],
  },
  page: { display: 'flex' },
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
