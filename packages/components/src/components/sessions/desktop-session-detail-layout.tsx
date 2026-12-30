import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { cn } from '@lody/views/lib/cn';
import type { ImperativePanelHandle } from 'react-resizable-panels';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/ui/resizable';
import { FocusScope } from '@/ui/focus-scope';
import { useIsCompactDesktop } from '@/hooks/use-mobile';
import { WORKSPACE_FOCUS_SCOPES } from '@/atoms';
import { useAtomValue } from 'jotai';
import { navigationRailBesidePageAtom } from '@/atoms/layout-state';
import {
  RAIL_HEADER_STYLE,
  useMacTrafficLightRowPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';

/** Bot and Session conversations share one row with their docked panel. */
export function useDesktopConversationHeaderStyle(): stylex.StyleXStyles {
  const rail = useAtomValue(navigationRailBesidePageAtom);
  const windows = useWindowsCaptionRowPadStyle();
  const mac = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  return rail && !windows ? RAIL_HEADER_STYLE : [styles.header, mac, windows];
}

export type DesktopSessionDetailLayoutProps = {
  defaultSizes: {
    main: number;
    sidebar: number;
  };
  /** Single merged top row: session tabs + right-side window controls. */
  topBar: ReactNode;
  chatSurfaces: ReactNode;
  terminalDock: ReactNode;
  secondaryPanel: ReactNode;
  sidebarOpen: boolean;
  /** A host with its own navigation columns can run out of room before the window does. */
  overlaySidebar?: boolean;
  onSidebarCollapse: () => void;
  deleteConfirmDialog: ReactNode;
  /**
   * One-shot "open the sidebar at least this wide" request, identified by an
   * ever-increasing `seq`. Raising only: an already-wider panel keeps its
   * size, and the request is dropped when the window is too narrow to spare
   * it (see MAIN_COLUMN_MIN_WIDTH_PX). Used by the PR tab, whose content is
   * unreadable at the default panel width. Inert under the compact overlay,
   * which already gives the panel the full window width.
   */
  sidebarMinWidthRequest?: { seq: number; minWidthPx: number } | null;
  /**
   * Bumped by the parent whenever `sidebarOpen` changes because panel state was
   * RESTORED — a session switch, or the `?pr=` deep link landing once the PR
   * resolves — rather than because the user asked for it.
   *
   * A restore renders straight to the target size instead of replaying the
   * expand/collapse transition. `flex-grow`/`min-width` are layout properties,
   * so animating them runs a full style → layout → paint → compositing pass
   * every frame for the whole detail tree; a trace of two session switches
   * spent ~400ms of near-saturated main thread per switch on exactly that, for
   * an animation the user never asked for. User-driven toggles still animate.
   */
  sidebarRestoreSeq?: number;
};

/** The conversation column keeps at least this much width when a sidebar
 *  min-width request is honored; below that the request is dropped. */
const MAIN_COLUMN_MIN_WIDTH_PX = 500;

const styles = stylex.create({
  header: { height: 44, flexShrink: 0 },
  resizeIndicator: {
    pointerEvents: 'none',
    height: 'calc(var(--spacing) * 7)',
    width: '3px',
    flexShrink: 0,
    borderRadius: 'calc(infinity * 1px)',
    backgroundColor: {
      default: 'hsl(var(--foreground))',
      [stylex.when.ancestor(':is([data-resize-handle-state="hover"]):not(:focus-visible)')]:
        'color-mix(in oklab, hsl(var(--foreground)) 30%, transparent)',
      [stylex.when.ancestor(':is([data-resize-handle-state="drag"]):not(:focus-visible)')]:
        'color-mix(in oklab, hsl(var(--foreground)) 70%, transparent)',
      [stylex.when.ancestor(':focus-visible')]:
        'color-mix(in oklab, hsl(var(--foreground)) 50%, transparent)',
    },
    opacity: {
      default: 0,
      [stylex.when.ancestor(
        ':is([data-resize-handle-state="hover"], [data-resize-handle-state="drag"], :focus-visible)'
      )]: 1,
    },
    scale: {
      default: null,
      [stylex.when.ancestor(':is([data-resize-handle-state="drag"], :focus-visible)')]: '1 1.25',
    },
    transitionProperty: 'background-color, opacity, scale',
    transitionDuration: '150ms',
    transitionTimingFunction: 'var(--default-transition-timing-function, ease)',
  },

  root: {
    position: 'relative',
    width: '100%',
    height: '100%',
  },
  group: {
    width: '100%',
    height: '100%',
  },
  chatPanel: {
    minWidth: 'min(280px, 100%)',
  },
  conversation: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    backgroundColor: 'hsl(var(--background))',
  },
  conversationBody: {
    position: 'relative',
    display: 'flex',
    minHeight: 0,
    flex: 1,
    flexDirection: 'column',
  },
  chatSurface: {
    minHeight: 0,
    flex: 1,
    overflow: 'hidden',
  },
  compactOverlay: {
    position: 'absolute',
    inset: 0,
    zIndex: 10,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'hsl(var(--background))',
  },
  fullHeight: {
    height: '100%',
  },
  panel: {
    backgroundColor: 'hsl(var(--background))',
    transitionTimingFunction: 'cubic-bezier(0.32, 0.72, 0, 1)',
  },
  panelTransition: {
    transitionProperty: 'flex-grow, min-width',
  },
  sidebarContent: {
    height: '100%',
  },
  sidebarClosing: {
    pointerEvents: 'none',
  },
  sidebarHidden: {
    visibility: 'hidden',
    pointerEvents: 'none',
  },
  resizeHandle: {
    backgroundColor: 'transparent',
    transitionProperty: 'opacity',
    transitionDuration: 'var(--default-transition-duration)',
    transitionTimingFunction: 'var(--default-transition-timing-function)',
  },
  resizeHandleVisible: { opacity: 1 },
  resizeHandleHidden: { opacity: 0, pointerEvents: 'none' },
});

export function DesktopSessionDetailLayout({
  defaultSizes,
  topBar,
  chatSurfaces,
  terminalDock,
  secondaryPanel,
  sidebarOpen,
  overlaySidebar = false,
  onSidebarCollapse,
  deleteConfirmDialog,
  sidebarMinWidthRequest,
  sidebarRestoreSeq = 0,
}: DesktopSessionDetailLayoutProps) {
  const sidebarPanelRef = useRef<ImperativePanelHandle>(null);
  const groupWrapperRef = useRef<HTMLDivElement>(null);
  const lastSidebarSizeRef = useRef(defaultSizes.sidebar);
  const previousSidebarOpenRef = useRef(sidebarOpen);
  const lastConsumedSidebarRequestSeqRef = useRef(0);
  const restoredRef = useRef(false);
  const [isResizing, setIsResizing] = useState(false);
  const shouldReduceMotion = useReducedMotion();
  const [appliedRestoreSeq, setAppliedRestoreSeq] = useState(sidebarRestoreSeq);
  const isRestoringSidebar = appliedRestoreSeq !== sidebarRestoreSeq;
  /* Compact desktop renders the side panel as an overlay over the chat
     column, so the resizable split is parked: the panel stays collapsed and
     `sidebarOpen` remains true underneath, letting the split come back at its
     remembered size when the window widens again. */
  const compact = useIsCompactDesktop() || overlaySidebar;
  const splitSidebarOpen = sidebarOpen && !compact;

  /** px → panel-group percent, or null when the window is too narrow to spare
   *  the width (the conversation column would drop below its floor). */
  const sidebarMinWidthToPercent = useCallback((minWidthPx: number): number | null => {
    const groupWidth = groupWrapperRef.current?.getBoundingClientRect().width ?? 0;
    if (groupWidth < minWidthPx + MAIN_COLUMN_MIN_WIDTH_PX) return null;
    return (minWidthPx / groupWidth) * 100;
  }, []);

  useLayoutEffect(() => {
    const panel = sidebarPanelRef.current;
    if (!panel) return;

    const wasOpen = previousSidebarOpenRef.current;
    previousSidebarOpenRef.current = splitSidebarOpen;
    // Every page shares one remembered width (`autoSaveId`), so the page before
    // this one may have left it collapsed at 0% while this page's panel is open.
    const restoredCollapsed =
      !restoredRef.current &&
      ((typeof panel.isCollapsed === 'function' && panel.isCollapsed()) || panel.getSize() === 0);
    restoredRef.current = true;

    if (splitSidebarOpen) {
      if (!wasOpen || restoredCollapsed) {
        let target = lastSidebarSizeRef.current;
        // A pending min-width request raises the restored size — never lowers.
        if (
          sidebarMinWidthRequest &&
          sidebarMinWidthRequest.seq !== lastConsumedSidebarRequestSeqRef.current
        ) {
          lastConsumedSidebarRequestSeqRef.current = sidebarMinWidthRequest.seq;
          const percent = sidebarMinWidthToPercent(sidebarMinWidthRequest.minWidthPx);
          if (percent != null) target = Math.max(target, percent);
        }
        panel.resize(target);
      }
      return;
    }

    if (wasOpen) {
      const currentSize = panel.getSize();
      if (currentSize > 0) {
        lastSidebarSizeRef.current = currentSize;
      }
    }
    panel.collapse();
  }, [splitSidebarOpen, sidebarMinWidthRequest, sidebarMinWidthToPercent]);

  // The sidebar is already open when the request arrives (e.g. the PR tab
  // takes over the empty state): apply it in place. Declared after the expand
  // effect so an expand triggered in the same commit consumes the request
  // first and this effect stands down.
  useLayoutEffect(() => {
    if (!sidebarMinWidthRequest || !splitSidebarOpen) return;
    if (sidebarMinWidthRequest.seq === lastConsumedSidebarRequestSeqRef.current) return;
    lastConsumedSidebarRequestSeqRef.current = sidebarMinWidthRequest.seq;
    const panel = sidebarPanelRef.current;
    if (!panel) return;
    const percent = sidebarMinWidthToPercent(sidebarMinWidthRequest.minWidthPx);
    if (percent == null) return;
    panel.resize(Math.max(panel.getSize(), percent));
  }, [sidebarMinWidthRequest, splitSidebarOpen, sidebarMinWidthToPercent]);

  // Re-arm the transition only once the browser has rendered a frame with it
  // suppressed. `panel.resize()` reaches the DOM through a PanelGroup state
  // update, so restoring the duration any earlier can land in the SAME style
  // recalc as the new `flex-grow` — and the restore would animate after all.
  useEffect(() => {
    if (!isRestoringSidebar) return undefined;
    const frame = requestAnimationFrame(() => setAppliedRestoreSeq(sidebarRestoreSeq));
    return () => cancelAnimationFrame(frame);
  }, [isRestoringSidebar, sidebarRestoreSeq]);

  const animatesSidebar = !shouldReduceMotion && !isRestoringSidebar;
  const transitionDuration = animatesSidebar ? '220ms' : '0ms';
  const [sidebarContentHidden, setSidebarContentHidden] = useState(!splitSidebarOpen);
  if (splitSidebarOpen && sidebarContentHidden) {
    setSidebarContentHidden(false);
  } else if (!splitSidebarOpen && !animatesSidebar && !sidebarContentHidden) {
    setSidebarContentHidden(true);
  }

  // Track compact-overlay exit so the split host never mounts a duplicate live
  // `secondaryPanel` / `FocusScope` while the overlay is still animating out.
  const compactOverlayActive = compact && sidebarOpen;
  const [prevCompactOverlayActive, setPrevCompactOverlayActive] = useState(compactOverlayActive);
  const [compactOverlayExiting, setCompactOverlayExiting] = useState(false);
  if (compactOverlayActive !== prevCompactOverlayActive) {
    setPrevCompactOverlayActive(compactOverlayActive);
    if (compactOverlayActive) {
      setCompactOverlayExiting(false);
    } else if (compact && animatesSidebar) {
      setCompactOverlayExiting(true);
    } else {
      setCompactOverlayExiting(false);
    }
  }

  return (
    <div ref={groupWrapperRef} {...stylex.props(styles.root)}>
      <ResizablePanelGroup
        direction="horizontal"
        className={stylex.props(styles.group).className}
        autoSaveId="session-detail-panels"
      >
        <ResizablePanel
          id="chat"
          order={1}
          defaultSize={defaultSizes.main}
          minSize={15}
          className={stylex.props(styles.chatPanel).className}
        >
          <FocusScope
            id={WORKSPACE_FOCUS_SCOPES.sessionConversation}
            data-lody-action-scope="conversation"
            className={cn(
              'group/close-scope',
              stylex.props(stylex.defaultMarker(), styles.conversation).className
            )}
          >
            {topBar}
            <div {...stylex.props(styles.conversationBody)}>
              <div inert={compactOverlayActive} {...stylex.props(styles.chatSurface)}>
                {chatSurfaces}
              </div>
              {terminalDock}
              {/* Compact desktop: the side panel takes over the region below
                  the top bar instead of splitting it — a 280px+280px split no
                  longer fits. The split panel above stays collapsed so the
                  open state (and its remembered width) survives un-compact. */}
              <AnimatePresence
                initial={false}
                presenceAffectsLayout={false}
                onExitComplete={() => setCompactOverlayExiting(false)}
              >
                {compactOverlayActive ? (
                  <motion.div
                    key="compact-overlay"
                    {...stylex.props(styles.compactOverlay)}
                    initial={animatesSidebar ? { opacity: 0, x: 16 } : false}
                    animate={{ opacity: 1, x: 0 }}
                    exit={compact && animatesSidebar ? { opacity: 0, x: 16 } : { opacity: 0 }}
                    transition={{
                      duration: compact && animatesSidebar ? 0.12 : 0,
                      ease: [0.2, 0, 0, 1],
                    }}
                  >
                    <FocusScope
                      id={WORKSPACE_FOCUS_SCOPES.sessionSidePanel}
                      className={stylex.props(styles.fullHeight).className}
                    >
                      {secondaryPanel}
                    </FocusScope>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          </FocusScope>
        </ResizablePanel>

        <ResizableHandle
          disabled={!splitSidebarOpen}
          // The seam is the side panel's own left hairline; the handle paints
          // nothing at rest. Hover or keyboard focus reveals one small ink
          // block centred on the seam — focus is taller and darker than hover,
          // drag darkest — so the divider stays quiet until someone reaches
          // for it. The 12px hit-area margins (not a wide element) own the
          // pointer target, so the block never shifts panel geometry.
          hitAreaMargins={{ coarse: 15, fine: 12 }}
          onDragging={setIsResizing}
          xstyle={[
            styles.resizeHandle,
            splitSidebarOpen ? styles.resizeHandleVisible : styles.resizeHandleHidden,
          ]}
          style={{ transitionDuration }}
        >
          <span aria-hidden {...stylex.props(styles.resizeIndicator)} />
        </ResizableHandle>
        <ResizablePanel
          ref={sidebarPanelRef}
          id="sidebar"
          order={2}
          defaultSize={splitSidebarOpen ? defaultSizes.sidebar : 0}
          minSize={10}
          collapsedSize={0}
          collapsible
          onCollapse={() => {
            // Only a user drag below the fold counts as a collapse request —
            // the compact overlay collapses this panel imperatively and must
            // not rewrite `sidebarOpen`.
            if (splitSidebarOpen && restoredRef.current) onSidebarCollapse();
          }}
          {...stylex.props(styles.panel, !isResizing && styles.panelTransition)}
          style={{
            minWidth: splitSidebarOpen ? 280 : 0,
            // While dragging, kill the transition entirely. Removing only the
            // transition-property class is not enough: transition-property
            // defaults to `all`, so the inline duration alone would animate
            // every flex-grow update and make the drag lag behind the pointer.
            transitionDuration: isResizing ? '0ms' : transitionDuration,
          }}
        >
          {/* Compact + open renders the panel in the overlay above instead,
              so this host mounts it only when the split owns it — including
              compact + closed, once any compact overlay exit has finished. */}
          {!compactOverlayActive && !compactOverlayExiting && (
            <motion.div
              className={
                stylex.props(
                  styles.sidebarContent,
                  !splitSidebarOpen && styles.sidebarClosing,
                  sidebarContentHidden && styles.sidebarHidden
                ).className
              }
              initial={false}
              animate={{ x: splitSidebarOpen ? 0 : '100%' }}
              inert={!splitSidebarOpen}
              aria-hidden={!splitSidebarOpen}
              onAnimationComplete={() => {
                if (!splitSidebarOpen) setSidebarContentHidden(true);
              }}
              transition={{
                duration: animatesSidebar ? 0.22 : 0,
                ease: [0.32, 0.72, 0, 1],
              }}
            >
              <FocusScope
                id={WORKSPACE_FOCUS_SCOPES.sessionSidePanel}
                className={stylex.props(styles.fullHeight).className}
              >
                {secondaryPanel}
              </FocusScope>
            </motion.div>
          )}
        </ResizablePanel>
      </ResizablePanelGroup>
      {deleteConfirmDialog}
    </div>
  );
}
