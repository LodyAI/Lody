import { useTranslation } from 'react-i18next';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useSpring,
  useTransform,
  type MotionValue,
} from 'framer-motion';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { PencilLine } from 'lucide-react';
import { isIOSRuntimeEnvironment } from '@/lib/native-platform';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { useNativeSideRail } from './native-side-rail';

export type MobileBottomTabBarTabSpec<TabKey extends string = string> = {
  key: TabKey;
  ios: ReactNode;
  material: ReactNode;
  iconSize?: string;
  /** Already-translated label rendered under the icon. */
  label: string;
};

/* Re-exported under both names for back-compat. */
export type MobileWorkspaceTab = 'local' | 'github' | 'chat';

export type MobileWorkspaceTabBarLabels = {
  localTab?: string;
  githubTab?: string;
  chatTab?: string;
  newChatAriaLabel?: string;
};

export type MobileWorkspaceTabBarScrollSignal = {
  readonly scrollTop: number;
  readonly seq: number;
};

export type MobileWorkspaceTabBarProps<TabKey extends string = string> = {
  tabs: ReadonlyArray<MobileBottomTabBarTabSpec<TabKey>>;
  /** Active tab. `null` shows no highlight (e.g. on the settings
     page, which is reachable from this bar but isn't itself one of
     the tabs). */
  selectedTab: TabKey | null;
  onTabSelect: (tab: TabKey) => void;
  /** When provided, renders the separate new-chat chip to the right
     of the tabbar pill. Omit when the surface doesn't make sense as
     a new-conversation entry point. */
  onNewChat?: () => void;
  newChatAriaLabel?: string;
  ariaLabel?: string;
  /** Retained for caller compatibility. Motion is instance-local and no longer
     uses shared layout identities. */
  layoutId?: string;
  theme?: 'ios' | 'material';
  /** When provided, the dock observes scroll on this element and
     collapses on downward scroll and expands on upward scroll. Omit to keep the dock
     always expanded. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** Imperative scroll signal for surfaces whose real scroll state is not a
     native DOM scroll event on a stable element, e.g. Monaco. */
  scrollSignal?: MobileWorkspaceTabBarScrollSignal | null;
  /** Aria label for the "tap to expand" affordance on the collapsed
     state's single visible chip. */
  expandAriaLabel?: string;
};

// One persistent spring owns all geometry. Retargeting preserves its velocity.
const DOCK_SPRING = { stiffness: 420, damping: 40, mass: 1, restDelta: 0.001, restSpeed: 0.001 };
const SCROLL_THRESHOLD = 14;
const AT_TOP_SLACK = 4;
const EXPANDED_PX = 56;
const COLLAPSED_PX = 48;
const PILL_INSET_PX = 8;
// Labels, selection fill and other tabs fade out together, and other tabs stop
// accepting input at the same progress.
const FADE_END = 0.4;

// The global reduced-motion rule gives * a nonzero transition duration.
// Explicitly opt out so CSS cannot interpolate MotionValue updates a second time.
const styles = stylex.create({
  dock: {
    position: 'fixed',
    left: 0,
    right: 0,
    maxWidth: 520,
    marginInline: 'auto',
    bottom: 0,
    zIndex: 30,
    display: 'flex',
    alignItems: 'end',
    gap: space[3],
    paddingInline: space[4],
    paddingTop: space[2],
    paddingBottom: `calc(${space[2]} + var(--k-safe-area-bottom, 0px))`,
    pointerEvents: 'none',
  },
  slot: { position: 'relative', flex: 1, minWidth: 0, height: EXPANDED_PX },
  shell: {
    transitionProperty: 'none',
    position: 'absolute',
    bottom: 0,
    left: 0,
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.medium,
    color: colors.label,
    pointerEvents: 'auto',
  },
  activeContent: { color: colors.accent },
  tabHover: {
    '::before': {
      content: '""',
      position: 'absolute',
      inset: '6px 2px',
      borderRadius: radius.full,
      pointerEvents: 'none',
      backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    },
  },
  highlight: {
    transitionProperty: 'none',
    position: 'absolute',
    inset: '6px 2px',
    borderRadius: radius.full,
    backgroundColor: `color-mix(in srgb, ${colors.accent} 20%, transparent)`,
  },
  icon: {
    ':is(*) > svg': {
      width: 'var(--mobile-tab-icon-size, calc(var(--spacing) * 6))',
      height: 'var(--mobile-tab-icon-size, calc(var(--spacing) * 6))',
    },
    transitionProperty: 'none',
    position: 'absolute',
    top: 0,
    left: '50%',
    marginLeft: -12,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
  },
  iconSize: (size: string) => ({ '--mobile-tab-icon-size': size }),
  label: {
    transitionProperty: 'none',
    position: 'absolute',
    bottom: 7,
    left: 0,
    right: 0,
    textAlign: 'center',
    fontSize: '0.72rem',
    lineHeight: 1.25,
    whiteSpace: 'nowrap',
  },
  fabSlot: {
    width: EXPANDED_PX,
    height: EXPANDED_PX,
    flexShrink: 0,
    display: 'flex',
    alignItems: 'end',
    justifyContent: 'end',
    pointerEvents: 'auto',
  },
});

function DockTab<TabKey extends string>({
  tab,
  index,
  count,
  width,
  progress,
  fade,
  active,
  hidden,
  collapsed,
  theme,
  expandAriaLabel,
  onClick,
  ref,
}: {
  tab: MobileBottomTabBarTabSpec<TabKey>;
  index: number;
  count: number;
  width: MotionValue<number>;
  progress: MotionValue<number>;
  fade: MotionValue<number>;
  active: boolean;
  hidden: boolean;
  collapsed: boolean;
  theme: 'ios' | 'material';
  expandAriaLabel: string;
  onClick: () => void;
  ref?: RefObject<HTMLButtonElement | null>;
}) {
  const cell = () => (width.get() - 2 * PILL_INSET_PX) / count;
  const x = useTransform(() => (PILL_INSET_PX + index * cell()) * (1 - progress.get()));
  const cellWidth = useTransform(() => cell() + (COLLAPSED_PX - cell()) * progress.get());
  const height = useTransform(progress, [0, 1], [EXPANDED_PX, COLLAPSED_PX]);
  const iconY = useTransform(progress, [0, 1], [8, 12]);
  const labelY = useTransform(progress, [0, 1], [0, -5]);
  const iconProps = stylex.props(
    styles.icon,
    active && styles.activeContent,
    tab.iconSize != null && styles.iconSize(tab.iconSize)
  );

  return (
    <Button
      ref={ref}
      variant="ghost"
      shape="pill"
      className={stylex.props(!active && styles.tabHover).className}
      render={
        <motion.button
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            padding: 0,
            x,
            width: cellWidth,
            height,
            opacity: active ? 1 : fade,
            zIndex: active ? 2 : 1,
            transition: 'none',
            backgroundColor: collapsed ? undefined : 'transparent',
          }}
        />
      }
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={collapsed && active ? expandAriaLabel : tab.label}
      aria-hidden={hidden || undefined}
      inert={hidden}
      tabIndex={hidden ? -1 : 0}
      onClick={onClick}
    >
      {active && (
        <motion.span
          aria-hidden="true"
          {...stylex.props(styles.highlight)}
          style={{ opacity: fade }}
        />
      )}
      <motion.span
        // Preserve the existing consumer-SVG sizing contract, including react-icons.
        {...iconProps}
        style={{ ...iconProps.style, y: iconY }}
      >
        {theme === 'ios' ? tab.ios : tab.material}
      </motion.span>
      <motion.span
        {...stylex.props(styles.label, active && styles.activeContent)}
        style={{ opacity: fade, y: labelY }}
      >
        {tab.label}
      </motion.span>
    </Button>
  );
}

export function MobileWorkspaceTabBar<TabKey extends string = string>({
  tabs,
  selectedTab,
  onTabSelect,
  onNewChat,
  newChatAriaLabel,
  ariaLabel,
  theme,
  scrollContainerRef,
  scrollSignal,
  expandAriaLabel,
}: MobileWorkspaceTabBarProps<TabKey>) {
  const { t } = useTranslation();
  const newChatLabel = newChatAriaLabel ?? t('chat.mobileHome.newChatAriaLabel', 'New chat');
  const expandLabel = expandAriaLabel ?? t('today.expand', 'Expand');
  const symbols: Record<string, string> = {
    inbox: 'bell',
    chat: 'bubble.left',
    schedules: 'clock',
    projects: 'folder',
    local: 'folder',
    github: 'folder',
    files: 'doc',
    settings: 'gearshape',
  };
  const sideRailVisible = useNativeSideRail(
    [
      ...tabs.map((tab) => ({
        id: `tab:${tab.key}`,
        label: tab.label,
        symbol: symbols[tab.key] ?? 'folder',
        selected: tab.key === selectedTab,
        onPress: () => onTabSelect(tab.key),
      })),
      ...(onNewChat
        ? [
            {
              id: 'new',
              label: newChatLabel,
              symbol: 'square.and.pencil',
              onPress: onNewChat,
            },
          ]
        : []),
    ],
    1
  );
  const resolvedTheme = theme ?? (isIOSRuntimeEnvironment() ? 'ios' : 'material');
  const [minimized, setMinimized] = useState(false);
  // A page outside this tab set must never collapse into an empty, unreachable pill.
  const collapsed = minimized && tabs.some((tab) => tab.key === selectedTab);
  const slot = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const selectedTabRef = useRef<HTMLButtonElement>(null);
  const width = useMotionValue(COLLAPSED_PX);
  const reduce = useReducedMotion();
  const progress = useSpring(0, DOCK_SPRING);
  const shellWidth = useTransform(
    () => width.get() + (COLLAPSED_PX - width.get()) * progress.get()
  );
  const height = useTransform(progress, [0, 1], [EXPANDED_PX, COLLAPSED_PX]);
  const cornerRadius = useTransform(height, (value) => value / 2);
  const fade = useTransform(progress, [0, FADE_END], [1, 0]);
  // Only crossing the fade boundary re-renders: React skips equal state.
  const [faded, setFaded] = useState(false);
  useMotionValueEvent(progress, 'change', (value) => setFaded(value >= FADE_END));
  const othersHidden = collapsed || faded;

  useLayoutEffect(() => {
    const element = slot.current;
    if (!element) return undefined;
    width.set(element.getBoundingClientRect().width);
    return observeResizeOnAnimationFrame(element, ([entry]) => width.set(entry.contentRect.width));
  }, [width, sideRailVisible]);

  useLayoutEffect(() => {
    progress[reduce ? 'jump' : 'set'](collapsed ? 1 : 0);
  }, [collapsed, progress, reduce]);

  // Signed distance travelled in the current direction; a reversal restarts it.
  const travelRef = useRef(0);
  const lastScrollTopRef = useRef<number | null>(null);
  const applyScrollTop = useCallback((scrollTop: number) => {
    const top = Math.max(0, scrollTop);
    const delta = top - (lastScrollTopRef.current ?? top);
    lastScrollTopRef.current = top;
    if (top <= AT_TOP_SLACK) {
      travelRef.current = 0;
      setMinimized(false);
    } else if (delta !== 0) {
      if (Math.sign(delta) !== Math.sign(travelRef.current)) travelRef.current = 0;
      travelRef.current += delta;
      if (Math.abs(travelRef.current) >= SCROLL_THRESHOLD) {
        // Move focus before React applies inert: browsers may blur an inert
        // control before a layout effect can discover the previous focus.
        if (delta > 0 && shell.current?.contains(document.activeElement)) {
          selectedTabRef.current?.focus({ preventScroll: true });
        }
        setMinimized(delta > 0);
      }
    }
  }, []);

  const hasScrollSignal = scrollSignal != null;
  useEffect(() => {
    // Monaco's signal and a mounted list can coexist. Only the active source
    // owns the baseline; switching sources must not manufacture a scroll delta.
    travelRef.current = 0;
    lastScrollTopRef.current = null;
    if (hasScrollSignal) return undefined;
    const element = scrollContainerRef?.current;
    if (!element) return undefined;
    applyScrollTop(element.scrollTop);
    const handleScroll = () => applyScrollTop(element.scrollTop);
    element.addEventListener('scroll', handleScroll, { passive: true });
    return () => element.removeEventListener('scroll', handleScroll);
  }, [applyScrollTop, scrollContainerRef, hasScrollSignal]);

  useEffect(() => {
    if (scrollSignal) applyScrollTop(scrollSignal.scrollTop);
  }, [applyScrollTop, scrollSignal]);

  const expand = () => {
    travelRef.current = 0;
    setMinimized(false);
  };

  if (sideRailVisible) return null;
  return (
    <div {...stylex.props(styles.dock)}>
      <div ref={slot} {...stylex.props(styles.slot)}>
        <motion.div
          ref={shell}
          role="tablist"
          aria-label={ariaLabel ?? t('mobileNavigation.label', 'Primary navigation')}
          {...stylex.props(styles.shell)}
          style={{ width: shellWidth, height, borderRadius: cornerRadius }}
        >
          {tabs.map((tab, index) => (
            <DockTab
              key={tab.key}
              tab={tab}
              index={index}
              count={tabs.length}
              width={width}
              progress={progress}
              fade={fade}
              ref={tab.key === selectedTab ? selectedTabRef : undefined}
              active={tab.key === selectedTab}
              hidden={tab.key !== selectedTab && othersHidden}
              collapsed={collapsed}
              theme={resolvedTheme}
              expandAriaLabel={expandLabel}
              onClick={() => (collapsed ? expand() : onTabSelect(tab.key))}
            />
          ))}
        </motion.div>
      </div>
      {onNewChat && (
        <div {...stylex.props(styles.fabSlot)}>
          <Button
            shape="pill"
            type="button"
            aria-label={newChatLabel}
            onClick={onNewChat}
            render={
              <motion.button
                style={{
                  width: height,
                  height,
                  transition: 'none',
                }}
              />
            }
          >
            <PencilLine size={24} strokeWidth={1.85} aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  );
}
