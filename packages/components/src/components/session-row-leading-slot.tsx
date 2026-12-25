import { cn } from '@lody/views/lib/cn';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { themeDuration, themeEasing, themeRadius, themeSpace } from '../style/theme-scale.stylex';

// Shared presentation only: anonymous readers must not import sidebar workspace controls.
export type SessionRowOpenedByTreeSlot =
  | {
      kind: 'opener';
      expanded: boolean;
      label: string;
      onToggle: () => void;
    }
  | {
      kind: 'child';
      isLastChild: boolean;
      /**
       * First nested row under an opener. Its trunk climbs into the opener's row to start near the chevron. Openers that carry a
       * second line (desktop GitHub worktree and local-project worktree rows, Updated mode) also
       * pass {@link tallOpener}. The share page omits it.
       */
      isFirstChild?: boolean;
      /**
       * Opener is taller than a one-line row (a project or branch/time second line).
       * Stretch the first child's upward trunk to close the gap.
       */
      tallOpener?: boolean;
    };

/**
 * The trunk is drawn from the ROW's height, not from a copy of it.
 *
 * A row is border + padding around one title line, and each list owns that
 * arithmetic, so the slot reads the result from `--sidebar-row-height`. Unset, it
 * is the app's one-line row: 1px border and 3px padding on each side around one
 * subheadline line (`8px + leading`, 26px at the default size). A list whose rows
 * are a different box sets the property on itself (the anonymous share reader does).
 *
 * The 14px slot is centered in the row, so it has `(row - 14px) / 2` to the row's
 * edge on each side. A trunk reaches that far up, and that far plus the list's 1px
 * `gap-px` down; one row's trunk then ends where the next one starts and nesting
 * reads as one line. Because the reach follows the row, a row that is taller or
 * shorter (the interface font size, a new title line height) cannot silently turn
 * the line into a dash per row. Rationale:
 * `.agents/docs/components-sidebar-session-tree.md`.
 *
 * A first child under a two-line opener (desktop local worktree or Updated mode) also climbs the
 * opener's project/branch line: its 4px gap plus one footnote line.
 */
const GROUP_HOVER = ':is(:where(.group):hover *)';
const GROUP_OPEN = ':is(:where(.group)[data-menu-open] *)';

const tree = stylex.create({
  groupFade: {
    opacity: { default: null, [GROUP_HOVER]: { '@media (hover: hover)': 0 }, [GROUP_OPEN]: 0 },
  },
  groupNoPointer: {
    pointerEvents: {
      default: null,
      [GROUP_HOVER]: { '@media (hover: hover)': 'none' },
      [GROUP_OPEN]: 'none',
    },
  },
  groupReveal: {
    opacity: { default: null, [GROUP_HOVER]: { '@media (hover: hover)': 1 }, [GROUP_OPEN]: 1 },
    pointerEvents: {
      default: null,
      [GROUP_HOVER]: { '@media (hover: hover)': 'auto' },
      [GROUP_OPEN]: 'auto',
    },
  },
  slot: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[3.5],
    flexShrink: 0,
    alignItems: 'center',
  },
  childSlot: { width: '26px', justifyContent: 'flex-start' },
  flatSlot: { width: themeSpace[3.5], justifyContent: 'center' },
  fade: {
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  childControlLeft: { left: '7px' },
  flatControlLeft: { left: '50%' },
  disclosure: {
    position: 'relative',
    zIndex: 20,
    display: 'flex',
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    color: { default: themeColors.sidebarForegroundMuted, ':hover': themeColors.sidebarForeground },
    transitionProperty: 'opacity, color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  glyph: { height: themeSpace[3.5], width: themeSpace[3.5] },
  chevron: {
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  expanded: { rotate: '0deg' },
  collapsed: { rotate: '-90deg' },
  connectorBox: { position: 'absolute', inset: 0 },
  /** Ink for the whole line at once, so trunk and curve do not darken where they overlap. */
  connectorInk: { position: 'absolute', inset: 0, opacity: 0.24 },
  trunk: {
    position: 'absolute',
    width: '1px',
    backgroundColor: 'hsl(var(--sidebar-foreground))',
    left: '7px',
  },
  /** The last trunk hands over to the curve instead of meeting it at a corner. */
  lastTrunk: { bottom: 'calc(50% + 8px)' },
  elbow: {
    position: 'absolute',
    bottom: 'calc(50% - 1px)',
    height: '9px',
    width: '13px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--sidebar-foreground))',
    borderWidth: '0 0 1px 1px',
    borderEndStartRadius: '8px',
    left: '7px',
  },
  menu: {
    position: 'absolute',
    top: '50%',
    zIndex: 20,
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    translate: '-50% -50%',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.md,
    opacity: 0,
    pointerEvents: 'none',
    color: {
      default: themeColors.sidebarForegroundMuted,
      ':hover': themeColors.sidebarForeground,
      [GROUP_OPEN]: 'hsl(var(--sidebar-foreground) / 1)',
    },
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--sidebar-foreground) / 0.15)',
      [GROUP_OPEN]: 'color-mix(in oklab, hsl(var(--sidebar-foreground) / 1) 15%, transparent)',
    },
    transitionProperty: 'opacity, color, background-color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  fromPreviousRow: {
    top: `calc((var(--sidebar-row-height, calc(8px + ${text.subheadlineLeading})) - 14px) / -2)`,
  },
  /** Climbs a little into a one-line parent, so the line starts near its disclosure. */
  fromOpener: {
    top: `calc((var(--sidebar-row-height, calc(8px + ${text.subheadlineLeading})) - 14px) / -2 - 4px)`,
  },
  fromTallOpener: {
    top: `calc((var(--sidebar-row-height, calc(8px + ${text.subheadlineLeading})) - 14px) / -2 - 10px - ${text.footnoteLeading})`,
  },
  intoNextRow: {
    bottom: `calc((var(--sidebar-row-height, calc(8px + ${text.subheadlineLeading})) - 14px) / -2 - 1px)`,
  },
});

/**
 * Maps one {@link OpenedBySessionTreeNode} to the leading slot's tree state.
 * Every session list renders the same three cases (opener with a disclosure,
 * nested child with a connector, plain flat row), so the mapping — including
 * the disclosure's i18n label — lives here rather than in each list.
 *
 * `onToggle` absent means the caller cannot fold, so an opener degrades to a
 * plain row rather than showing a dead control.
 */
export function buildSessionRowOpenedByTreeSlot(
  node: { depth: 0 | 1; childCount: number; expanded: boolean; isLastChild: boolean },
  t: TFunction,
  onToggle?: () => void
): SessionRowOpenedByTreeSlot | undefined {
  if (node.childCount > 0 && onToggle) {
    return {
      kind: 'opener',
      expanded: node.expanded,
      label: node.expanded
        ? t('sessions.openedBy.collapse', 'Hide opened sessions')
        : t('sessions.openedBy.expand', 'Show {{count}} opened sessions', {
            count: node.childCount,
          }),
      onToggle,
    };
  }
  return node.depth === 1 ? { kind: 'child', isLastChild: node.isLastChild } : undefined;
}

export function SessionRowLeadingSlot({
  openedByTree,
  showMenuButton = false,
  menuLabel,
  /** Fade the rest state while hovering (e.g. 'group-hover/row:opacity-0' for named groups). */
  fadeClassName = stylex.props(tree.groupFade).className,
  /** Disable an opener disclosure while its ⋯ replacement is active. */
  restPointerClassName = stylex.props(tree.groupNoPointer).className,
  /** Reveal the ⋯ button while hovering. */
  revealClassName = stylex.props(tree.groupReveal).className,
}: {
  openedByTree?: SessionRowOpenedByTreeSlot;
  showMenuButton?: boolean;
  menuLabel?: string;
  fadeClassName?: string;
  restPointerClassName?: string;
  revealClassName?: string;
}) {
  const { t } = useTranslation();
  const childTree = openedByTree?.kind === 'child' ? openedByTree : null;
  const openerTree = openedByTree?.kind === 'opener' ? openedByTree : null;
  const restClassName = showMenuButton ? fadeClassName : undefined;
  const controlLeft = childTree ? tree.childControlLeft : tree.flatControlLeft;

  return (
    <div
      data-session-row-leading-slot=""
      {...stylex.props(tree.slot, childTree ? tree.childSlot : tree.flatSlot)}
    >
      {openerTree ? (
        <button
          type="button"
          data-session-opened-by-toggle=""
          aria-label={openerTree.label}
          aria-expanded={openerTree.expanded}
          title={openerTree.label}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openerTree.onToggle();
          }}
          className={cn(
            stylex.props(tree.disclosure, showMenuButton && tree.fade).className,
            showMenuButton && cn(restClassName, restPointerClassName)
          )}
        >
          <ChevronDown
            {...stylex.props(
              tree.glyph,
              tree.chevron,
              openerTree.expanded ? tree.expanded : tree.collapsed
            )}
            aria-hidden="true"
          />
        </button>
      ) : childTree ? (
        <div
          className={cn(
            stylex.props(tree.connectorBox, showMenuButton && tree.fade).className,
            restClassName
          )}
        >
          <span aria-hidden="true" {...stylex.props(tree.connectorInk)}>
            <span
              data-session-tree-connector="trunk"
              data-session-tree-connector-variant={
                childTree.isFirstChild && childTree.tallOpener ? 'tall-opener' : 'row'
              }
              {...stylex.props(
                tree.trunk,
                !childTree.isFirstChild
                  ? tree.fromPreviousRow
                  : childTree.tallOpener
                    ? tree.fromTallOpener
                    : tree.fromOpener,
                childTree.isLastChild ? tree.lastTrunk : tree.intoNextRow
              )}
            />
            {childTree.isLastChild ? (
              <span data-session-tree-connector="elbow" {...stylex.props(tree.elbow)} />
            ) : null}
          </span>
        </div>
      ) : null}
      {showMenuButton ? (
        <button
          type="button"
          aria-label={menuLabel ?? t('sessions.moreActions', 'More actions')}
          onClick={(event) => {
            // Open the row's existing right-click menu from a left click on ⋯.
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            event.currentTarget.dispatchEvent(
              new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: Math.round(rect.left),
                clientY: Math.round(rect.bottom),
              })
            );
          }}
          className={cn(
            // Overlay a 20px hit target centered on the 14px leading slot so the ⋯
            // gets a visible rounded hover chip (it reads as clickable) without
            // the tiny slot footprint clipping the background.
            stylex.props(tree.menu, controlLeft).className,
            // The trigger itself stays pressed-looking while its menu is open,
            // not just the row around it.
            revealClassName
          )}
        >
          <MoreHorizontal {...stylex.props(tree.glyph)} />
        </button>
      ) : null}
    </div>
  );
}
