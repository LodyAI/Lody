import type { ComponentType, ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@lody/views/lib/cn';
import { themeColors } from '../../style/theme-colors.stylex';

/**
 * Active tab uses `@lody/ui`'s raised tray-key material (`trayRaised` +
 * `sheen.raised` + `shadow.raised`), so it reads as brighter and lightly lifted
 * above recessed `trayBackground` inactive tabs in both light and dark modes
 * (never `--tab-active`/`--tab-inactive`, which collapse onto `--background` in
 * dark themes). `borderWidth: 0` keeps `shadow.raised`'s top inset catchlight
 * flush with the outer edge instead of pushing the padding-box inward by 1px.
 */
export const tabPillStyles = stylex.create({
  active: {
    backgroundColor: colors.trayRaised,
    backgroundImage: sheen.raised,
    borderWidth: 0,
    boxShadow: shadow.raised,
    color: themeColors.tabActiveForeground,
    transitionProperty: 'none',
  },
  inactive: {
    backgroundColor: {
      default: colors.trayBackground,
      ':hover': {
        default: null,
        '@media (hover: hover)': 'color-mix(in oklab, hsl(var(--foreground)) 9%, transparent)',
      },
    },
    backgroundImage: 'none',
    borderWidth: 0,
    boxShadow: 'none',
    color: {
      default: themeColors.tabInactiveForeground,
      ':hover': {
        default: null,
        '@media (hover: hover)': themeColors.tabHoverForeground,
      },
    },
    transitionProperty: 'none',
  },
  solo: {
    backgroundColor: 'transparent',
    backgroundImage: 'none',
    borderWidth: 0,
    boxShadow: 'none',
    color: themeColors.tabActiveForeground,
    transitionProperty: 'none',
  },
});

export const TAB_PILL_ACTIVE_CLASS = stylex.props(tabPillStyles.active).className;
export const TAB_PILL_INACTIVE_CLASS = stylex.props(tabPillStyles.inactive).className;

const styles = stylex.create({
  strip: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    paddingBlock: '3px',
    paddingInline: '1px',
  },
  pill: {
    display: 'flex',
    height: '32px',
    minWidth: 0,
    alignItems: 'center',
    gap: space[1.5],
    borderRadius: 'var(--radius-md)',
    borderWidth: 0,
    paddingInline: space[3],
    fontSize: '0.9em',
    fontWeight: 500,
  },
  icon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  label: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

export interface TabPillItem<Key extends string = string> {
  key: Key;
  label: ReactNode;
  icon?: ComponentType<{ className?: string }>;
}

interface TabPillStripProps<Key extends string> {
  items: TabPillItem<Key>[];
  activeKey: Key;
  onSelect: (key: Key) => void;
  ariaLabel: string;
  className?: string;
  /** Per-pill overrides, e.g. a width cap for titles that must truncate. */
  itemClassName?: string;
}

/**
 * A small, static row of "browser tab" pills for a fixed, short set of views
 * (e.g. Board/List). Mirrors `SessionTabBar`'s tab-pill visual language (same
 * measured active/inactive colors) but without its dynamic-width, drag-reorder,
 * or close-button machinery — that exists for an open-ended list of session
 * tabs, which a two-item view switcher never needs.
 */
export function TabPillStrip<Key extends string>({
  items,
  activeKey,
  onSelect,
  ariaLabel,
  className,
  itemClassName,
}: TabPillStripProps<Key>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(stylex.props(styles.strip).className, className)}
    >
      {items.map(({ key, label, icon: Icon }) => {
        const active = key === activeKey;
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(key)}
            className={cn(
              stylex.props(styles.pill, active ? tabPillStyles.active : tabPillStyles.inactive)
                .className,
              itemClassName
            )}
          >
            {Icon ? <Icon className={stylex.props(styles.icon).className} /> : null}
            <span {...stylex.props(styles.label)}>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
