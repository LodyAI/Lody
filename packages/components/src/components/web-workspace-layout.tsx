import { Suspense, memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useReducedMotion } from 'framer-motion';
import { useLocation } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import { LoroAppSidebar } from './loro-app-sidebar';
import { getDefaultSidebarWidth, MAX_DESKTOP_SIDEBAR_WIDTH } from './loro-sidebar';
import { ErrorBoundary } from './error-boundary';
import { useKeyboardNavigation } from '../hooks/use-keyboard-navigation';
import { useIsCompactDesktop } from '../hooks/use-mobile';
import {
  compactDesktopLayoutAtom,
  navigationSidebarHiddenAtom,
  navigationSidebarVisibleAtom,
  railFullPageActiveAtom,
  sidebarCollapsedAtom,
  sidebarLastWidthAtom,
  WORKSPACE_FOCUS_SCOPES,
} from '../atoms';
import {
  getWebWorkspaceLayoutRootClassName,
  isRailFullPageRoute,
  isSettingsRoute,
} from './workspace-layout-utils';
import { FocusScope } from '@/ui/focus-scope';
import { WindowDragStrip } from '@/ui/window-drag-region';
import { cn } from '@lody/views/lib/cn';
import { getNavigationSidebarMinWidth } from '@/lib/boot-shell-script';
import { CompactNavigationDialog } from './compact-navigation-dialog';
import { GlobalInboxIsland, WorkspaceInboxProvider } from '../inbox';
import { WorkspaceCard, WorkspaceColumns } from './workspace-frame';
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
import { getIpcServices } from '@/lib/electron-ipc-client';
import { NAVIGATION_RAIL_WIDTH, navigationRailChromeStyles } from './navigation-rail';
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
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const [railContainer, setRailContainer] = useState<HTMLDivElement | null>(null);
  const railShown = useAtomValue(navigationRailShownAtom);
  const railShellActive = !compact && railShown;
  const fullPageRailRoute = railShellActive && isRailFullPageRoute(pathname);
  const setRailFullPageActive = useSetAtom(railFullPageActiveAtom);

  useLayoutEffect(() => {
    setRailFullPageActive(fullPageRailRoute);
    return () => setRailFullPageActive(false);
  }, [fullPageRailRoute, setRailFullPageActive]);

  // A pinned Today column owns Today links and the history controls while
  // the list is hidden. Keep it present until the user unpins it.
  const todayColumnShown = !compact && todayPinned;
  // Keep the lazy type for this pin even after the module resolves. Switching to
  // the eager type on the next list toggle would remount the outline.
  const TodayPinnedColumn = useMemo(
    () => (todayColumnShown ? getTodayPinnedColumnComponent() : null),
    [todayColumnShown]
  );
  const clampedTodayColumnWidth = Math.min(
    Math.max(Math.round(todayColumnWidth), TODAY_COLUMN_MIN_WIDTH),
    TODAY_COLUMN_MAX_WIDTH
  );
  const division = useVerticalDivision();
  // Effective on-screen visibility: compact may auto-suppress the sidebar even
  // while the persisted preference says open — see atoms/layout-state.ts.
  const sidebarVisible = useAtomValue(navigationSidebarVisibleAtom);
  const sidebarUserHidden = useAtomValue(navigationSidebarHiddenAtom);
  const effectiveSidebarVisible = railShellActive
    ? !sidebarUserHidden && !fullPageRailRoute
    : sidebarVisible;
  // The viewport hook knows the window is compact one commit before the layout bridge
  // syncs that into atom state, and only the synced state applies the compact
  // auto-hide. Until then the navigation would mount open and close again before its
  // opening frame, an exit Base UI never finishes. Open it only once they agree.
  const compactSynced = useAtomValue(compactDesktopLayoutAtom);
  const compactNavigationOpen = compact && compactSynced && sidebarVisible;
  const macWindowControls = useMacWindowControls();
  const settingsRoute = isSettingsRoute(pathname);
  // The native buttons belong to the rail even when its secondary list is hidden.
  const buttonsOnRail =
    macWindowControls &&
    !settingsRoute &&
    (railShellActive || (botModeEnabled && compactNavigationOpen));
  useLayoutEffect(() => {
    if (!buttonsOnRail) return;
    const app = getIpcServices()?.app;
    if (!app) return;
    const positionButtons = (visible: boolean) => {
      void app.setNavigationRailVisible(visible).catch((error: unknown) => {
        console.warn('Failed to position window buttons', error);
      });
    };
    positionButtons(true);
    return () => positionButtons(false);
  }, [buttonsOnRail]);
  const setSidebarCollapsed = useSetAtom(sidebarCollapsedAtom);
  const sidebarLastWidth = useAtomValue(sidebarLastWidthAtom);
  const shouldReduceMotion = useReducedMotion();
  const sidebarRef = useRef<HTMLDivElement>(null);
  const mainPaneRef = useRef<HTMLDivElement>(null);
  const mainPaneAnimRef = useRef<Animation | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [layoutRoot, setLayoutRoot] = useState<HTMLDivElement | null>(null);
  const wasSidebarVisibleRef = useRef(effectiveSidebarVisible);

  // LoroSidebar clamps its persisted default. The hidden wrapper must release
  // that same actual width, or an old out-of-range preference leaves a gap.
  const sidebarSlideWidth = Math.min(
    Math.max(
      sidebarLastWidth > 0 ? sidebarLastWidth : getDefaultSidebarWidth(botModeEnabled),
      getNavigationSidebarMinWidth()
    ),
    MAX_DESKTOP_SIDEBAR_WIDTH
  );
  const rootProps = stylex.props(
    styles.root,
    railShellActive && navigationRailChromeStyles.surface
  );
  // Only use a division when each side can hold its own usable surface.
  const visibleRailWidth = railShellActive ? NAVIGATION_RAIL_WIDTH : 0;
  const fold =
    !compact &&
    !fullPageRailRoute &&
    division &&
    division.left - visibleRailWidth >= 240 &&
    division.viewportWidth - division.left - division.width >= 240
      ? division
      : null;
  const visibleSidebarWidth = fold ? fold.left - visibleRailWidth : sidebarSlideWidth;

  const wasFullPageRef = useRef(fullPageRailRoute);
  useLayoutEffect(() => {
    const wasFullPage = wasFullPageRef.current;
    wasFullPageRef.current = fullPageRailRoute;
    const wasVisible = wasSidebarVisibleRef.current;
    wasSidebarVisibleRef.current = effectiveSidebarVisible;
    if (wasVisible === effectiveSidebarVisible) return undefined;

    if (wasVisible && !effectiveSidebarVisible && !compact && !settingsRoute) {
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

    if (compact || shouldReduceMotion || settingsRoute || fullPageRailRoute || wasFullPage) return undefined;
    const sidebarEl = sidebarRef.current;
    const mainPaneEl = mainPaneRef.current;
    const finishTransition = beginSidebarLayoutTransition(SIDEBAR_TRANSITION_FALLBACK_MS);
    if (!sidebarEl) return finishTransition;

    const restMarginRight = `${effectiveSidebarVisible ? (fold?.width ?? 0) : -visibleSidebarWidth}px`;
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
      visibleSidebarWidth > 0
    ) {
      if (effectiveSidebarVisible) {
        // Opening: hold the negative margin during the slide so the right edge
        // stays full-width, then settle the resting margin once on completion.
        sidebarEl.style.marginRight = `${-visibleSidebarWidth}px`;
        const fromX = currentOffset ?? 0;
        anim = mainPaneEl.animate(
          [
            { transform: `translateX(${fromX}px)` },
            { transform: `translateX(${visibleSidebarWidth}px)` },
          ],
          { duration: SIDEBAR_TRANSITION_MS, easing: SIDEBAR_TRANSITION_EASING }
        );
      } else {
        // Closing: the negative margin is already committed (one layout); slide
        // the full-width content pane smoothly left alongside the sidebar.
        const fromX = currentOffset ?? visibleSidebarWidth;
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
      if (effectiveSidebarVisible && fold === null) {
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
      if (effectiveSidebarVisible && fold === null) {
        sidebarEl.style.marginRight = restMarginRight;
      }
      finishTransition();
    };
  }, [
    compact,
    fold,
    fullPageRailRoute,
    settingsRoute,
    shouldReduceMotion,
    effectiveSidebarVisible,
    visibleSidebarWidth,
  ]);
  useKeyboardNavigation();

  const pinnedToday =
    todayColumnShown && TodayPinnedColumn ? (
      // Outside the pathname-keyed boundary: navigating the main area keeps Today mounted.
      <ErrorBoundary key="today" name="TodayColumn" variant="section">
        <Suspense fallback={<div style={{ width: clampedTodayColumnWidth, flexShrink: 0 }} />}>
          <TodayPinnedColumn />
        </Suspense>
      </ErrorBoundary>
    ) : null;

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
            getWebWorkspaceLayoutRootClassName({ surface: railShellActive ? 'rail' : 'sidebar' }),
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
                    <div
                      ref={setRailContainer}
                      style={{ width: NAVIGATION_RAIL_WIDTH }}
                      {...stylex.props(styles.rail)}
                    />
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
          ) : botModeEnabled ? (
            <div
              ref={setRailContainer}
              style={{ width: NAVIGATION_RAIL_WIDTH }}
              hidden={!railShown}
              {...stylex.props(styles.rail, !railShown && styles.railHidden)}
            />
          ) : null}
          <WorkspaceColumns
            shared={railShellActive}
            todayFirst={railShellActive && todayColumnShown}
            mode={fullPageRailRoute ? 'page' : effectiveSidebarVisible ? 'list' : 'collapsed'}
          >
            {railShellActive && pinnedToday}
            {!compact ? (
              <div
                ref={sidebarRef}
                {...stylex.props(
                  styles.sidebarColumn,
                  fullPageRailRoute && styles.sidebarColumnHidden
                )}
                style={
                  fullPageRailRoute
                    ? undefined
                    : {
                        width: fold ? visibleSidebarWidth : undefined,
                        transform: `translateX(${effectiveSidebarVisible ? 0 : -visibleSidebarWidth}px)`,
                        marginRight: effectiveSidebarVisible
                          ? (fold?.width ?? 0)
                          : -visibleSidebarWidth,
                        transitionProperty: 'transform',
                        transitionDuration: shouldReduceMotion ? '0ms' : `${SIDEBAR_TRANSITION_MS}ms`,
                        transitionTimingFunction: SIDEBAR_TRANSITION_EASING,
                      }
                }
                aria-hidden={!effectiveSidebarVisible}
                inert={!effectiveSidebarVisible}
              >
                <DesktopSidebarContent
                  pathname={pathname}
                  fitDivision={fold !== null}
                  railContainer={railContainer}
                />
              </div>
            ) : null}
            <div ref={mainPaneRef} {...stylex.props(styles.mainPane)}>
            {!railShellActive && pinnedToday}
            <FocusScope
              ref={contentRef}
              id={WORKSPACE_FOCUS_SCOPES.content}
              inert={compactNavigationOpen}
              onFocusCapture={(event) => {
                // Capture before inert can blur the opener during the open commit.
                returnFocusRef.current = event.target;
              }}
              style={
                fold && !effectiveSidebarVisible
                  ? { marginLeft: visibleSidebarWidth + fold.width }
                  : undefined
              }
              className={stylex.props(styles.content).className}
            >
              <WindowDragStrip />
              <GlobalInboxIsland />
              <ErrorBoundary name="AppContent" variant="section" resetKeys={[pathname]}>
                <WorkspaceCard anchored={(effectiveSidebarVisible || todayColumnShown) && !compact}>
                  {children}
                </WorkspaceCard>
              </ErrorBoundary>
            </FocusScope>
            </div>
          </WorkspaceColumns>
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
  /** Encloses any trailing Today column and content pane so both translate together on GPU. */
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
  sidebarColumnHidden: {
    display: 'none',
  },
});
