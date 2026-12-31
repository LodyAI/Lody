import { Suspense, memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useReducedMotion } from 'framer-motion';
import { useLocation } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import { LoroAppSidebar } from './loro-app-sidebar';
import { DEFAULT_DESKTOP_SIDEBAR_WIDTH, MAX_DESKTOP_SIDEBAR_WIDTH } from './loro-sidebar';
import { ErrorBoundary } from './error-boundary';
import { useKeyboardNavigation } from '../hooks/use-keyboard-navigation';
import { useIsCompactDesktop } from '../hooks/use-mobile';
import {
  compactDesktopLayoutAtom,
  navigationSidebarVisibleAtom,
  sidebarCollapsedAtom,
  sidebarLastWidthAtom,
  WORKSPACE_FOCUS_SCOPES,
} from '../atoms';
import { getWebWorkspaceLayoutRootClassName, isSettingsRoute } from './workspace-layout-utils';
import { FocusScope } from '@/ui/focus-scope';
import { WindowDragStrip } from '@/ui/window-drag-region';
import { cn } from '@lody/views/lib/cn';
import {
  getNavigationSidebarDefaultWidth,
  getNavigationSidebarMinWidth,
} from '@/lib/boot-shell-script';
import { CompactNavigationDialog } from './compact-navigation-dialog';
import { GlobalInboxIsland, WorkspaceInboxProvider } from '../inbox';
import { WorkspaceCard } from './workspace-frame';
import {
  TODAY_COLUMN_MAX_WIDTH,
  TODAY_COLUMN_MIN_WIDTH,
  todayColumnWidthAtom,
  todayPinnedAtom,
} from '@/atoms/sidebar-state';
import { getTodayPinnedColumnComponent } from './today/today-pinned-column-code';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { navigationRailShownAtom } from '@/atoms/layout-state';
import { useMacWindowControls } from '@/hooks/use-mac-window-controls';
import { getNavigationRailWidth } from './navigation-rail';
import { useVerticalDivision } from './mobile/use-vertical-division';
import { beginSidebarLayoutTransition } from '@/lib/sidebar-layout-transition';

const SIDEBAR_TRANSITION_MS = 220;
const SIDEBAR_TRANSITION_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const SIDEBAR_TRANSITION_FALLBACK_MS = SIDEBAR_TRANSITION_MS + 60;

function readElementTranslateX(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === 'none') return 0;
  if (typeof DOMMatrixReadOnly === 'function') {
    return new DOMMatrixReadOnly(transform).m41;
  }
  const match = transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+),/);
  return match ? Number.parseFloat(match[1] ?? '0') || 0 : 0;
}

const DesktopSidebarContent = memo(function DesktopSidebarContent({
  pathname,
  fitDivision,
  railContainer,
}: {
  pathname: string;
  fitDivision: boolean;
  railContainer: HTMLElement | null;
}) {
  return (
    <ErrorBoundary name="AppSidebar" variant="section" resetKeys={[pathname]}>
      <LoroAppSidebar
        pauseSidebarSourcesWhenHidden
        overlay={fitDivision}
        railContainer={railContainer}
        xstyle={[styles.desktopSidebar, fitDivision && styles.fitDivision]}
      />
    </ErrorBoundary>
  );
});

export function WebWorkspaceLayout({ children }: { children: ReactNode }) {
  // Only the pathname drives this layout (settings branch + error boundary
  // resets), so search-only navigations (dialogs, panels) don't re-render the
  // whole workspace shell.
  const pathname = useLocation({ select: (l) => l.pathname });
  const compact = useIsCompactDesktop();
  const todayPinned = useAtomValue(todayPinnedAtom);
  const todayColumnWidth = useAtomValue(todayColumnWidthAtom);
  const todayColumnShown = !compact && todayPinned;
  const TodayPinnedColumn = todayColumnShown ? getTodayPinnedColumnComponent() : null;
  const clampedTodayColumnWidth = Math.min(
    Math.max(Math.round(todayColumnWidth), TODAY_COLUMN_MIN_WIDTH),
    TODAY_COLUMN_MAX_WIDTH
  );
  const division = useVerticalDivision();
  // Effective on-screen visibility: compact may auto-suppress the sidebar even
  // while the persisted preference says open — see atoms/layout-state.ts.
  const sidebarVisible = useAtomValue(navigationSidebarVisibleAtom);
  // The viewport hook knows the window is compact one commit before the layout bridge
  // syncs that into atom state, and only the synced state applies the compact
  // auto-hide. Until then the navigation would mount open and close again before its
  // opening frame, an exit Base UI never finishes. Open it only once they agree.
  const compactSynced = useAtomValue(compactDesktopLayoutAtom);
  const compactNavigationOpen = compact && compactSynced && sidebarVisible;
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const [railContainer, setRailContainer] = useState<HTMLDivElement | null>(null);
  const railShown = useAtomValue(navigationRailShownAtom);
  const macWindowControls = useMacWindowControls();
  // The list's own first row holds the window buttons; only without it must the rail.
  const railWidth = railShown ? getNavigationRailWidth(macWindowControls && !sidebarVisible) : 0;
  const setSidebarCollapsed = useSetAtom(sidebarCollapsedAtom);
  const sidebarLastWidth = useAtomValue(sidebarLastWidthAtom);
  const shouldReduceMotion = useReducedMotion();
  const sidebarRef = useRef<HTMLDivElement>(null);
  const mainPaneRef = useRef<HTMLDivElement>(null);
  const mainPaneAnimRef = useRef<Animation | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [layoutRoot, setLayoutRoot] = useState<HTMLDivElement | null>(null);
  const wasSidebarVisibleRef = useRef(sidebarVisible);

  const settingsRoute = isSettingsRoute(pathname);
  // Keep the sidebar mounted while sliding via GPU-composited transforms.
  // LoroSidebar clamps its persisted default. The hidden wrapper must release
  // that same actual width, or an old out-of-range preference leaves a gap.
  const sidebarSlideWidth = Math.min(
    Math.max(
      sidebarLastWidth > 0
        ? sidebarLastWidth
        : getNavigationSidebarDefaultWidth(DEFAULT_DESKTOP_SIDEBAR_WIDTH),
      getNavigationSidebarMinWidth()
    ),
    MAX_DESKTOP_SIDEBAR_WIDTH
  );
  const rootProps = stylex.props(styles.root);
  // Only use a division when each side can hold its own usable surface.
  const fold =
    !compact &&
    division &&
    division.left - railWidth >= 240 &&
    division.viewportWidth - division.left - division.width >= 240
      ? division
      : null;
  const visibleSidebarWidth = fold ? fold.left - railWidth : sidebarSlideWidth;
  const railWidthDelta =
    railShown && macWindowControls
      ? getNavigationRailWidth(true) - getNavigationRailWidth(false)
      : 0;
  const mainSlideDistance = Math.max(0, visibleSidebarWidth - railWidthDelta);

  useLayoutEffect(() => {
    const wasVisible = wasSidebarVisibleRef.current;
    wasSidebarVisibleRef.current = sidebarVisible;
    if (wasVisible === sidebarVisible) return undefined;

    if (wasVisible && !sidebarVisible && !compact && !settingsRoute) {
      const active = document.activeElement;
      // Setting inert can move focus to <body> before layout effects run. A
      // sidebar popover can also have focus in a portal outside this subtree.
      // Preserve focus in another panel or a modal, but dismiss sidebar popovers.
      const inOtherScope =
        active instanceof Element &&
        active.closest('[data-focus-scope]') &&
        !sidebarRef.current?.contains(active);
      const inModal = active instanceof Element && active.closest('[aria-modal="true"]');
      if (!inOtherScope && !inModal) {
        contentRef.current?.focus({ preventScroll: true });
      }
    }

    if (compact || shouldReduceMotion || settingsRoute) return undefined;
    const sidebarEl = sidebarRef.current;
    const mainPaneEl = mainPaneRef.current;
    const finishTransition = beginSidebarLayoutTransition(SIDEBAR_TRANSITION_FALLBACK_MS);
    if (!sidebarEl) return finishTransition;

    const restMarginRight = `${sidebarVisible ? (fold?.width ?? 0) : -visibleSidebarWidth}px`;
    const activeMainAnim = mainPaneAnimRef.current;
    const currentOffset = activeMainAnim && mainPaneEl ? readElementTranslateX(mainPaneEl) : null;
    if (activeMainAnim) {
      activeMainAnim.cancel();
      mainPaneAnimRef.current = null;
    }

    // GPU-composited push-slide: keep the content pane at full width during the
    // 220 ms slide and translate both panes on the compositor so Chromium never
    // runs per-frame layout/paint/ResizeObserver storms across the content tree.
    let anim: Animation | null = null;
    if (
      fold === null &&
      mainPaneEl &&
      typeof mainPaneEl.animate === 'function' &&
      mainSlideDistance > 0
    ) {
      if (sidebarVisible) {
        // Opening: hold the negative margin during the slide so the right edge
        // stays full-width, then settle the resting margin once on completion.
        sidebarEl.style.marginRight = `${-mainSlideDistance}px`;
        const fromX = currentOffset ?? 0;
        anim = mainPaneEl.animate(
          [
            { transform: `translateX(${fromX}px)` },
            { transform: `translateX(${mainSlideDistance}px)` },
          ],
          { duration: SIDEBAR_TRANSITION_MS, easing: SIDEBAR_TRANSITION_EASING }
        );
      } else {
        // Closing: the negative margin is already committed (one layout); slide
        // the full-width content pane smoothly left alongside the sidebar.
        const fromX = currentOffset ?? mainSlideDistance;
        anim = mainPaneEl.animate(
          [{ transform: `translateX(${fromX}px)` }, { transform: 'translateX(0px)' }],
          { duration: SIDEBAR_TRANSITION_MS, easing: SIDEBAR_TRANSITION_EASING }
        );
      }
      mainPaneAnimRef.current = anim;
    }

    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (anim && mainPaneAnimRef.current === anim) {
        mainPaneAnimRef.current = null;
      }
      if (sidebarVisible && fold === null) {
        sidebarEl.style.marginRight = restMarginRight;
      }
      anim?.cancel();
      finishTransition();
    };

    if (anim) {
      anim.onfinish = settle;
      anim.oncancel = () => {
        if (mainPaneAnimRef.current === anim) mainPaneAnimRef.current = null;
      };
    }

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== sidebarEl) return;
      if (event.propertyName === 'transform') {
        settle();
      }
    };
    sidebarEl.addEventListener('transitionend', handleTransitionEnd);
    sidebarEl.addEventListener('transitioncancel', handleTransitionEnd);
    return () => {
      sidebarEl.removeEventListener('transitionend', handleTransitionEnd);
      sidebarEl.removeEventListener('transitioncancel', handleTransitionEnd);
      if (anim) {
        anim.onfinish = null;
        anim.oncancel = null;
        anim.cancel();
        if (mainPaneAnimRef.current === anim) mainPaneAnimRef.current = null;
      }
      if (sidebarVisible && fold === null) {
        sidebarEl.style.marginRight = restMarginRight;
      }
      finishTransition();
    };
  }, [
    compact,
    fold,
    mainSlideDistance,
    settingsRoute,
    shouldReduceMotion,
    sidebarVisible,
    visibleSidebarWidth,
  ]);
  useKeyboardNavigation();

  return (
    <WorkspaceInboxProvider>
      {settingsRoute ? (
        <div className={getWebWorkspaceLayoutRootClassName({ settingsRoute: true })}>
          <WindowDragStrip />
          <div {...stylex.props(styles.settingsPane)}>
            <GlobalInboxIsland />
            <ErrorBoundary name="AppContent" variant="section" resetKeys={[pathname]}>
              {children}
            </ErrorBoundary>
          </div>
        </div>
      ) : (
        <div
          ref={setLayoutRoot}
          {...rootProps}
          className={cn(
            getWebWorkspaceLayoutRootClassName({ surface: 'sidebar' }),
            rootProps.className
          )}
        >
          {compact ? (
            <CompactNavigationDialog
              open={compactNavigationOpen}
              onOpenChange={(open) => setSidebarCollapsed(!open)}
              container={layoutRoot}
              returnFocus={returnFocusRef}
            >
              <ErrorBoundary name="AppSidebar" variant="section" resetKeys={[pathname]}>
                {botModeEnabled ? (
                  <div {...stylex.props(styles.compactNavigation)}>
                    <div ref={setRailContainer} {...stylex.props(styles.rail)} />
                    <LoroAppSidebar
                      overlay
                      railContainer={railContainer}
                      xstyle={[styles.overlaySidebar, styles.compactList]}
                    />
                  </div>
                ) : (
                  <LoroAppSidebar overlay xstyle={styles.overlaySidebar} />
                )}
              </ErrorBoundary>
            </CompactNavigationDialog>
          ) : (
            <>
              {botModeEnabled ? (
                <div
                  ref={setRailContainer}
                  hidden={!railShown}
                  {...stylex.props(styles.rail, !railShown && styles.railHidden)}
                  style={{ width: railWidth }}
                />
              ) : null}
              <div
                ref={sidebarRef}
                {...stylex.props(styles.sidebarColumn)}
                style={{
                  width: fold ? visibleSidebarWidth : undefined,
                  transform: `translateX(${sidebarVisible ? 0 : -visibleSidebarWidth}px)`,
                  marginRight: sidebarVisible ? (fold?.width ?? 0) : -visibleSidebarWidth,
                  transitionProperty: 'transform',
                  transitionDuration: shouldReduceMotion ? '0ms' : `${SIDEBAR_TRANSITION_MS}ms`,
                  transitionTimingFunction: SIDEBAR_TRANSITION_EASING,
                }}
                aria-hidden={!sidebarVisible}
                inert={!sidebarVisible}
              >
                <DesktopSidebarContent
                  pathname={pathname}
                  fitDivision={fold !== null}
                  railContainer={railContainer}
                />
              </div>
            </>
          )}
          <div ref={mainPaneRef} {...stylex.props(styles.mainPane)}>
            {todayColumnShown && TodayPinnedColumn ? (
              // Outside the pathname-keyed boundary: navigating the main area keeps Today mounted.
              <ErrorBoundary name="TodayColumn" variant="section">
                <Suspense
                  fallback={<div style={{ width: clampedTodayColumnWidth, flexShrink: 0 }} />}
                >
                  <TodayPinnedColumn />
                </Suspense>
              </ErrorBoundary>
            ) : null}
            <FocusScope
              ref={contentRef}
              id={WORKSPACE_FOCUS_SCOPES.content}
              inert={compactNavigationOpen}
              onFocusCapture={(event) => {
                // Capture before inert can blur the opener during the open commit.
                returnFocusRef.current = event.target;
              }}
              style={
                fold && !sidebarVisible
                  ? { marginLeft: visibleSidebarWidth + fold.width }
                  : undefined
              }
              className={stylex.props(styles.content).className}
            >
              <WindowDragStrip />
              <GlobalInboxIsland />
              <ErrorBoundary name="AppContent" variant="section" resetKeys={[pathname]}>
                {/* Beside a pinned Today card the main card anchors to it, as it does to the
                    sidebar: the Today card's own rim keeps 4px of ground between them. */}
                <WorkspaceCard anchored={(sidebarVisible || todayColumnShown) && !compact}>
                  {children}
                </WorkspaceCard>
              </ErrorBoundary>
            </FocusScope>
          </div>
        </div>
      )}
    </WorkspaceInboxProvider>
  );
}

const styles = stylex.create({
  fitDivision: { width: '100%' },
  desktopSidebar: {
    height: '100%',
    transitionProperty: 'box-shadow',
    transitionDuration: '150ms',
    transitionTimingFunction: 'var(--default-transition-timing-function)',
  },
  /** Above the list, which slides out beneath it. */
  rail: {
    position: 'relative',
    zIndex: 11,
    flexShrink: 0,
    height: '100%',
  },
  railHidden: { display: 'none' },
  compactNavigation: { display: 'flex', width: '100%', height: '100%' },
  compactList: { flexGrow: 1, minWidth: 0 },
  overlaySidebar: {
    height: '100%',
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderColor: 'hsl(var(--sidebar-border) / 1)',
    boxShadow: 'var(--shadow-xl)',
  },
  /** The settings route's single pane, under the window drag strip. */
  settingsPane: {
    position: 'relative',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
  },
  /** Encloses the pinned Today column and content pane so both translate together on GPU. */
  mainPane: {
    display: 'flex',
    minWidth: 'calc(var(--spacing) * 0)',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    height: '100%',
    overflow: 'hidden',
  },
  /** The content pane shrinks beside the sidebar and clips its own viewport. */
  content: {
    position: 'relative',
    display: 'flex',
    minWidth: 'calc(var(--spacing) * 0)',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
  },
  /** The layout root: the sidebar's plane, with the content beside it. */
  root: { position: 'relative' },
  /** The sidebar's own column, slid out of view when it is closed. */
  sidebarColumn: {
    position: 'relative',
    zIndex: 10,
    height: '100%',
    flexShrink: 0,
    contain: 'layout style',
  },
});
