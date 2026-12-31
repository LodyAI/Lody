import {
  memo,
  useCallback,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactElement,
  type MouseEvent,
} from 'react';
import { flushSync } from 'react-dom';
import {
  ScrollController,
  type ControllerCallbacks,
  type ScrollHost,
} from '@/lib/conversation-scroll/controller';
import {
  IDLE_TOUCH_ADAPTER,
  stepTouchAdapter,
  type TouchAdapterEffect,
  type TouchAdapterEvent,
  type TouchAdapterState,
  type TouchPoint,
} from '@/lib/conversation-scroll/input-state';
import {
  getSavedScrollState,
  recordScrollEngineDiagnostic,
  saveScrollState,
} from '@/lib/conversation-scroll/saved-state';
import { recordSessionRenderTrace, shortTraceId } from '@/lib/session-render-trace';
import { scrollDebug } from '@/hooks/scroll-debug-log';
import { useIsMobile } from '@/hooks/use-mobile';
import {
  isSidebarLayoutTransitioning,
  subscribeSidebarLayoutTransition,
} from '@/lib/sidebar-layout-transition';
import type { ConversationRowComponent, ConversationScrollerProps } from './types';
import { compensateConversationScroll } from './scroll-compensation';

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT');

const isUpwardNavigationKey = (event: KeyboardEvent): boolean =>
  event.key === 'PageUp' ||
  event.key === 'Home' ||
  event.key === 'ArrowUp' ||
  (event.key === ' ' && event.shiftKey);

const isNavigationKey = (event: KeyboardEvent): boolean =>
  isUpwardNavigationKey(event) ||
  event.key === 'PageDown' ||
  event.key === 'End' ||
  event.key === 'ArrowDown' ||
  event.key === ' ';

/**
 * Whether input over `target` scrolls some element nested inside the
 * viewport (a code block, a terminal) rather than the viewport itself.
 */
function inputScrollsNestedElement(
  target: EventTarget | null,
  viewport: Element,
  upward: boolean
): boolean {
  let element = target instanceof Element ? target : null;
  while (element && element !== viewport) {
    if (element instanceof HTMLElement) {
      const overflowY = getComputedStyle(element).overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        (upward
          ? element.scrollTop > 0
          : element.scrollHeight - element.clientHeight - element.scrollTop > 0)
      )
        return true;
    }
    element = element.parentElement;
  }
  return false;
}

export const prefersReducedMotion = (): boolean => {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
};

const EngineRowItem = memo(function EngineRowItem({
  Item,
  rowKey,
  index,
  top,
  register,
  children,
}: {
  Item: ConversationRowComponent;
  rowKey: string;
  index: number;
  top: number;
  register: (element: HTMLElement | null, key: string) => void;
  children: ReactElement;
}) {
  // Registered by key: indexes shift when rows are inserted above.
  const ref = useCallback(
    (element: HTMLElement | null) => register(element, rowKey),
    [register, rowKey]
  );
  return (
    <Item
      ref={ref}
      index={index}
      style={{ position: 'absolute', top, left: 0, width: '100%', contain: 'layout style' }}
    >
      {children}
    </Item>
  );
});

/** The viewport's edges fade out over the messages. */
const EDGE_FADE_PX = 64;
/** Bounded idle fallback for wheel/trackpad scrolling on hosts without native `scrollend`. */
const WHEEL_SCROLL_END_IDLE_MS = 180;

/**
 * The conversation list: rendered and scrolled by the conversation scroll engine
 * (`lib/conversation-scroll`). The engine is the viewport's only
 * programmatic writer and owns the rows container's height; this component
 * renders the engine's plan and executes its commit protocol:
 *
 * - every commit's layout effect continues the engine's transaction;
 * - a transaction that needs another commit re-renders synchronously (a state
 *   update from a layout effect, or `flushSync` from an observer, a scroll
 *   event or a command), so the first painted frame is already covered;
 * - the viewport is never hidden (I7).
 *
 * Design: `.agents/notes/implemented/architecture/2026-09-27-conversation-scroll-engine.md`.
 */
export function EngineConversationScroller({
  sessionId,
  renderRow,
  rowMeta,
  item,
  keepMounted,
  initialWindowReady,
  hidden = false,
  entryAnchor = null,
  suppressAutoScrollRef,
  onAtBottomChange,
  onScroll,
  onStateChange,
  layoutKey,
  viewportClassName,
  viewportStyle,
  trailing,
  bufferSize,
  handleRef,
}: ConversationScrollerProps) {
  const isMobile = useIsMobile();
  const [, forceCommit] = useReducer((count: number) => count + 1, 0);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);
  const rowElements = useRef(new Map<string, HTMLElement>());
  const keyOfElement = useRef(new WeakMap<Element, string>());
  const closestRow = useCallback((start: Element) => {
    for (let element: Element | null = start; element; element = element.parentElement) {
      const key = keyOfElement.current.get(element);
      if (key !== undefined) return { element, key };
    }
    return null;
  }, []);
  const pendingDisclosureReveal = useRef<{ button: HTMLElement; rowKey: string } | null>(null);
  const rowObserver = useRef<ResizeObserver | null>(null);
  const cancelTouchRef = useRef<(() => void) | null>(null);
  const inLayoutEffect = useRef(false);
  const widthRef = useRef(0);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const [isSticky, setIsSticky] = useState(() =>
    entryAnchor && entryAnchor.token > 0
      ? entryAnchor.mode === 'follow' || entryAnchor.rowKey === null
      : getSavedScrollState(sessionId)?.intent.kind !== 'read'
  );
  const [revealed, setRevealed] = useState(false);
  const lastReportedScroll = useRef<number | null>(null);

  const latest = useRef({ onAtBottomChange, onScroll, suppressAutoScrollRef, layoutKey });
  latest.current = { onAtBottomChange, onScroll, suppressAutoScrollRef, layoutKey };

  const layoutVersion = (width: number) => `${Math.round(width)}|${latest.current.layoutKey}`;

  const hostRef = useRef<ScrollHost | null>(null);
  if (!hostRef.current) {
    const viewport = () => viewportRef.current;
    hostRef.current = {
      readScrollTop: () => viewport()?.scrollTop ?? 0,
      readScrollHeight: () => viewport()?.scrollHeight ?? 0,
      readViewportHeight: () => viewport()?.clientHeight ?? 0,
      readContentTop: () => {
        const element = viewport();
        const container = containerRef.current;
        if (!element || !container) return 0;
        return (
          container.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop
        );
      },
      readPaddingBottom: () => {
        const element = viewport();
        return element ? parseFloat(getComputedStyle(element).paddingBottom) || 0 : 0;
      },
      // The scroll engine stores layout-space CSS pixels. A conversation can
      // live under a transformed camera (the onboarding still does this), and
      // getBoundingClientRect() reports the visually scaled height there. Use
      // the untransformed border-box height so later rows keep their real gaps.
      measure: (keys) => keys.map((key) => rowElements.current.get(key)?.offsetHeight),
      setContentShift:
        typeof navigator !== 'undefined' &&
        (/(?:iPhone|iPad|iPod)/.test(navigator.userAgent) ||
          (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
          ? (px) => {
              if (containerRef.current) containerRef.current.style.marginTop = `${-px}px`;
            }
          : undefined,
      setExtent: (px) => {
        if (containerRef.current) containerRef.current.style.height = `${Math.max(0, px)}px`;
      },
      setReplyRoom: (px, disclosureSpace = false) => {
        const spacer = spacerRef.current;
        if (!spacer) return;
        spacer.style.height = `${Math.max(0, Math.round(px))}px`;
        if (disclosureSpace && px > 0) {
          spacer.setAttribute('data-conversation-disclosure-space', '');
        } else {
          spacer.removeAttribute('data-conversation-disclosure-space');
        }
      },
      writeScrollTop: (value) => {
        const element = viewport();
        if (element) element.scrollTop = value;
      },
      scrollBy: (delta) => {
        const element = viewport();
        if (!element) return;
        compensateConversationScroll(element, delta);
      },
      requestCommit: (sync) => {
        if (sync && !inLayoutEffect.current) flushSync(forceCommit);
        else forceCommit();
      },
      scheduleMicrotask: (callback) => queueMicrotask(callback),
      isSuppressed: () => Boolean(latest.current.suppressAutoScrollRef?.current),
      prefersReducedMotion,
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (handle) => cancelAnimationFrame(handle),
    };
  }

  const controllerRef = useRef<ScrollController | null>(null);
  if (!controllerRef.current) {
    const saved = getSavedScrollState(sessionId);
    controllerRef.current = new ScrollController({
      host: hostRef.current,
      savedState: saved,
      entryAnchor,
      initialViewportHeight: typeof window === 'undefined' ? 800 : window.innerHeight,
      overscanPx: bufferSize,
    });
    scrollDebug('engine-mount', {
      sessionId,
      restored:
        entryAnchor && entryAnchor.token > 0 ? 'entry-anchor' : (saved?.intent.kind ?? 'none'),
    });
  }
  const controller = controllerRef.current;
  const callbacks: ControllerCallbacks = {
    onStickyChange: (sticky) => {
      setIsSticky(sticky);
      latest.current.onAtBottomChange?.(sticky);
    },
    onFirstCycle: () => setRevealed(true),
    onScroll: (offset) => {
      // Same offset from a later commit must not setState: the view's
      // `onScroll` lives in a layout effect (afterCommit) and a repeating
      // update is React #185.
      const previous = lastReportedScroll.current;
      if (previous !== null && Math.abs(previous - offset) < 0.5) return;
      lastReportedScroll.current = offset;
      latest.current.onScroll?.(offset);
    },
    onDiagnostic: (diagnostic) => {
      recordScrollEngineDiagnostic(sessionId, diagnostic);
      scrollDebug('engine-cycle', { ...diagnostic });
      if (
        diagnostic.reason === 'update-loop' ||
        !diagnostic.covered ||
        diagnostic.pendingExternalMove
      ) {
        recordSessionRenderTrace(
          `scroll-engine ${shortTraceId(sessionId)} ${diagnostic.reason} covered=${diagnostic.covered} pending=${diagnostic.pendingExternalMove} commits=${diagnostic.supplementaryCommits}${diagnostic.synchronousCommits === undefined ? '' : ` synchronous=${diagnostic.synchronousCommits} intent=${diagnostic.intent} target=${diagnostic.target} actual=${diagnostic.actual} anchor=${diagnostic.anchorKey} resolved=${diagnostic.resolvedKey}`}`
        );
      }
    },
    onMomentumEnd: (stats) => {
      scrollDebug('engine-momentum', { ...stats });
      recordSessionRenderTrace(
        `scroll-engine ${shortTraceId(sessionId)} momentum compensations=${stats.compensations} interrupted=${stats.interruptions}`
      );
    },
    onMinRowViolation: (key, height) => {
      if (import.meta.env?.DEV) {
        console.warn(
          `[scroll-engine] row ${key} measured ${height}px, below the minimum row height`
        );
      }
    },
  };
  controller.setCallbacks(callbacks);
  controller.setHidden(hidden);
  controller.syncRows(rowMeta, 1);
  controller.syncEntryAnchor(entryAnchor);
  controller.setMustMount(keepMounted ?? []);
  const plan = controller.plan();

  // Persist on unmount: the next open of this session restores from it. The
  // setup resumes the controller, so StrictMode's cleanup-then-setup on a live
  // component does not leave it disposed. Declared first, so its setup
  // runs before the commit effect below.
  useLayoutEffect(() => {
    controller.resume();
    return () => {
      saveScrollState(sessionId, controller.savedState());
      controller.dispose();
    };
  }, [controller, sessionId]);

  // Continue the engine's transaction after every commit, before paint.
  useLayoutEffect(() => {
    inLayoutEffect.current = true;
    try {
      const width = viewportRef.current?.clientWidth ?? 0;
      if (width > 0) {
        widthRef.current = width;
        controller.setLayoutVersion(layoutVersion(width));
      }
      if (!controller.afterCommit()) return;
      const pending = pendingDisclosureReveal.current;
      if (!pending) return;
      if (!pending.button.isConnected) {
        pendingDisclosureReveal.current = null;
        return;
      }
      // A memoized tool leaf can commit its body after the list's own update.
      // Its row resize will finish the check; a later toggle replaces this request.
      if (pending.button.getAttribute('aria-expanded') !== 'true') return;
      const row = rowElements.current.get(pending.rowKey);
      const viewport = viewportRef.current;
      if (!row || !viewport) return;
      const body =
        pending.button.dataset.conversationDisclosure === 'group'
          ? row.nextElementSibling
          : pending.button.nextElementSibling;
      const detail =
        pending.button.dataset.conversationDisclosure === 'group'
          ? (body?.querySelector('[data-text-selectable]') ?? body)
          : (body?.firstElementChild ?? body);
      if (!detail) return;
      pendingDisclosureReveal.current = null;
      const viewportRect = viewport.getBoundingClientRect();
      // Check the newly measured body, including spacing and removed tail padding.
      if (detail.getBoundingClientRect().top < viewportRect.bottom - 0.5) return;
      const scale = viewportRect.height / viewport.clientHeight;
      if (!(scale > 0)) return;
      const rowTop = row.getBoundingClientRect().top;
      controller.preserveDisclosure(
        pending.rowKey,
        (pending.button.getBoundingClientRect().top - rowTop) / scale,
        (detail.getBoundingClientRect().top - rowTop) / scale
      );
    } finally {
      inLayoutEffect.current = false;
    }
  });

  useLayoutEffect(() => {
    onStateChange({ scrollElement, revealed, isSticky });
  }, [isSticky, onStateChange, revealed, scrollElement]);

  useLayoutEffect(() => {
    handleRef.current = {
      get scrollOffset() {
        return controller.scrollOffset;
      },
      get contentOffset() {
        return controller.contentOffset;
      },
      get scrollSize() {
        return controller.scrollSize;
      },
      get viewportSize() {
        return controller.viewportSize;
      },
      findItemIndex: (offset) => controller.findItemIndex(offset),
      getItemOffset: (index) => controller.getItemOffset(index),
      getItemSize: (index) => controller.getItemSize(index),
      scrollRowToTop: (index, { smooth, offset = 0 }) => {
        cancelTouchRef.current?.();
        controller.jumpToIndex(index, smooth, Math.max(0, offset));
      },
      revealContent: (content, { smooth }) => {
        const viewport = viewportRef.current;
        const start = 'startContainer' in content ? content.startContainer.parentElement : content;
        const row = start && closestRow(start);
        const line =
          content.getClientRects()[0] ??
          (content instanceof Element ? content.getBoundingClientRect() : undefined);
        if (!viewport || !row || !line) return;
        const viewportRect = viewport.getBoundingClientRect();
        const scale = viewportRect.height / viewport.clientHeight;
        if (!(scale > 0)) return;
        const top = (line.top - viewportRect.top) / scale;
        const lineHeight = Math.min(line.height / scale, 48);
        const height = controller.viewportSize;
        const topSafe = Math.max(EDGE_FADE_PX, controller.contentOffset);
        if (top >= topSafe && top + lineHeight <= height - EDGE_FADE_PX) return;
        cancelTouchRef.current?.();
        // Leave some of what precedes the line above it, clearing the top inset/fade.
        const intoRow = (line.top - row.element.getBoundingClientRect().top) / scale;
        controller.jumpToRow(row.key, intoRow - Math.max(height / 4, topSafe), smooth);
      },
      scrollToBottom: () => {
        cancelTouchRef.current?.();
        controller.scrollToBottom();
      },
      anchorToRow: (index) => {
        cancelTouchRef.current?.();
        controller.anchorToRow(index);
      },
      retargetAnchor: (index) => controller.retargetAnchor(index),
      preserveDisclosure: (rowKey, offsetPx, targetScreenY) => {
        cancelTouchRef.current?.();
        controller.preserveDisclosure(rowKey, offsetPx, undefined, targetScreenY);
      },
    };
    return () => {
      handleRef.current = null;
    };
  }, [closestRow, controller, handleRef]);

  const registerRow = useCallback((element: HTMLElement | null, key: string) => {
    const previous = rowElements.current.get(key);
    if (previous && previous !== element) {
      rowObserver.current?.unobserve(previous);
      keyOfElement.current.delete(previous);
      rowElements.current.delete(key);
    }
    if (element) {
      rowElements.current.set(key, element);
      keyOfElement.current.set(element, key);
      rowObserver.current?.observe(element);
    }
  }, []);

  const pendingRowResizesRef = useRef<Map<string, number>>(new Map());
  const pendingViewportResizeRef = useRef(false);

  // Row size changes that do not come from a commit (images, fonts, late
  // highlighting). Sizes our own commits cause are equal and ignored.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      if (isSidebarLayoutTransitioning()) {
        for (const entry of entries) {
          const key = keyOfElement.current.get(entry.target);
          if (!key) continue;
          const height =
            entry.borderBoxSize?.[0]?.blockSize ?? (entry.target as HTMLElement).offsetHeight;
          pendingRowResizesRef.current.set(key, height);
        }
        return;
      }
      const resized: Array<{ key: string; height: number }> = [];
      for (const entry of entries) {
        const key = keyOfElement.current.get(entry.target);
        if (!key) continue;
        const height =
          entry.borderBoxSize?.[0]?.blockSize ?? (entry.target as HTMLElement).offsetHeight;
        resized.push({ key, height });
      }
      if (resized.length) controller.onRowsResized(resized);
    });
    rowObserver.current = observer;
    for (const element of rowElements.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      rowObserver.current = null;
      pendingRowResizesRef.current.clear();
    };
  }, [controller]);

  // Viewport height (composer, keyboard, dock) and width (layout version).
  useLayoutEffect(() => {
    const element = scrollElement;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    let previous = { width: element.clientWidth, height: element.clientHeight };
    widthRef.current = previous.width;
    // A list mounted hidden has no width yet; showing it resizes the viewport.
    if (previous.width > 0) controller.setLayoutVersion(layoutVersion(previous.width));
    const applyViewportResize = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      if (next.width === previous.width && next.height === previous.height) return;
      previous = next;
      widthRef.current = next.width;
      pendingRowResizesRef.current.clear();
      controller.onViewportResized(layoutVersion(next.width));
    };
    const observer = new ResizeObserver(() => {
      if (isSidebarLayoutTransitioning()) {
        pendingViewportResizeRef.current = true;
        return;
      }
      applyViewportResize();
    });
    observer.observe(element);
    const unsubscribeTransition = subscribeSidebarLayoutTransition((transitioning) => {
      if (transitioning) return;
      if (pendingViewportResizeRef.current) {
        pendingViewportResizeRef.current = false;
        applyViewportResize();
        return;
      }
      if (pendingRowResizesRef.current.size > 0) {
        const resized = Array.from(pendingRowResizesRef.current, ([key, height]) => ({
          key,
          height,
        }));
        pendingRowResizesRef.current.clear();
        controller.onRowsResized(resized);
      }
    });
    return () => {
      unsubscribeTransition();
      observer.disconnect();
      pendingViewportResizeRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, scrollElement]);

  // The conversation font setting is part of the layout version.
  const firstLayoutKey = useRef(true);
  useLayoutEffect(() => {
    if (firstLayoutKey.current) {
      firstLayoutKey.current = false;
      return;
    }
    controller.onViewportResized(layoutVersion(widthRef.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, layoutKey]);

  // Reader input and scroll events.
  useLayoutEffect(() => {
    const element = scrollElement;
    if (!element) return undefined;
    const ownerDocument = element.ownerDocument;
    const nativeScrollEnd = 'onscrollend' in element;
    let touchState: TouchAdapterState = IDLE_TOUCH_ADAPTER;
    let tailTimer: ReturnType<typeof setTimeout> | null = null;
    let wheelEndTimer: ReturnType<typeof setTimeout> | null = null;
    let nextTimerToken = 1;
    const allocateToken = () => {
      nextTimerToken += 1;
      return nextTimerToken;
    };
    const clearTailTimer = () => {
      if (tailTimer !== null) clearTimeout(tailTimer);
      tailTimer = null;
    };
    const clearWheelEndTimer = () => {
      if (wheelEndTimer !== null) clearTimeout(wheelEndTimer);
      wheelEndTimer = null;
    };
    const armWheelEndTimer = () => {
      if (nativeScrollEnd) return;
      if (wheelEndTimer !== null) clearTimeout(wheelEndTimer);
      wheelEndTimer = setTimeout(() => {
        wheelEndTimer = null;
        finishScrollEnd();
      }, WHEEL_SCROLL_END_IDLE_MS);
    };
    const finishScrollEnd = () => {
      controller.onScrollEnd();
      saveScrollState(sessionId, controller.savedState());
    };
    const singleTouch = (touches: TouchList): TouchPoint | null => {
      if (touches.length !== 1) return null;
      const touch = touches[0]!;
      return { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    };
    const dispatchTouch = (event: TouchAdapterEvent) => {
      const transition = stepTouchAdapter(touchState, event, allocateToken);
      touchState = transition.state;
      for (const effect of transition.effects) {
        applyTouchEffect(effect);
      }
    };
    const applyTouchEffect = (effect: TouchAdapterEffect) => {
      switch (effect.type) {
        case 'cancel-timer':
          clearTailTimer();
          break;
        case 'arm-timer': {
          clearTailTimer();
          const { token, delayMs } = effect;
          tailTimer = setTimeout(() => {
            tailTimer = null;
            dispatchTouch({
              type: 'tail-timeout',
              token,
              scrollTop: element.scrollTop,
              nowMs: Date.now(),
              hasPendingShift: controller.hasPendingShift,
            });
          }, delayMs);
          break;
        }
        case 'controller-touch-start':
          controller.setTouchActive(true);
          break;
        case 'controller-touch-release':
          controller.setTouchActive(false, effect.continuesAfterRelease);
          break;
        case 'controller-release-up':
          controller.release('touch-up');
          break;
        case 'controller-scroll-end':
          finishScrollEnd();
          break;
      }
    };
    cancelTouchRef.current = () => {
      clearWheelEndTimer();
      dispatchTouch({ type: 'cancel-all' });
    };

    const onScrollEvent = () => {
      const isOwnWrite = controller.isExpectedScrollEvent();
      dispatchTouch({
        type: 'scroll',
        scrollTop: element.scrollTop,
        isOwnWrite,
        nowMs: Date.now(),
        nativeScrollEnd,
      });
      if (wheelEndTimer !== null && !isOwnWrite) {
        armWheelEndTimer();
      }
      controller.onScrollEvent();
    };
    const onNativeScrollEnd = () => {
      clearWheelEndTimer();
      dispatchTouch({ type: 'scroll-end' });
    };
    const canScroll = (upward: boolean) => {
      // Passive wheel delivery can follow its native offset change. Accept
      // either the last observed position or the live position as its origin.
      const observed = controller.physicalScrollOffset;
      return upward
        ? Math.max(observed, element.scrollTop) > 0
        : Math.min(observed, element.scrollTop) < element.scrollHeight - element.clientHeight;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.deltaY === 0 || event.ctrlKey) return;
      if (element.scrollHeight <= element.clientHeight) return;
      // A code block or terminal scrolling inside a row is not the conversation.
      if (inputScrollsNestedElement(event.target, element, event.deltaY < 0)) return;
      if (!canScroll(event.deltaY < 0)) return;
      dispatchTouch({ type: 'cancel-all' });
      controller.onReaderInput(event.deltaY < 0);
      armWheelEndTimer();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isNavigationKey(event) || isEditableTarget(event.target))
        return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        event.key === ' ' &&
        target instanceof Element &&
        target.closest('button, [role="button"]')
      )
        return;
      // Observe bubbling keys after row controls can prevent default. A body
      // key can scroll this viewport after a click, but needs actual movement
      // to confirm which scroll container the browser chose.
      if (target !== ownerDocument.body && !element.contains(target)) return;
      const upward = isUpwardNavigationKey(event);
      if (inputScrollsNestedElement(target, element, upward)) return;
      if (!canScroll(upward)) return;
      dispatchTouch({ type: 'cancel-all' });
      controller.onReaderInput(upward, { confirmOnly: target === ownerDocument.body });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 0 && event.pointerType !== 'touch') {
        clearWheelEndTimer();
        dispatchTouch({ type: 'cancel-all' });
        controller.setPointerHeld(true);
      }
    };
    const onPointerUp = () => controller.setPointerHeld(false);
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' && event.buttons === 0) {
        controller.setPointerHeld(false);
      }
    };
    const onWindowBlur = () => controller.setPointerHeld(false);
    const onTouchStart = (event: TouchEvent) => {
      clearWheelEndTimer();
      dispatchTouch({ type: 'touch-start', touch: singleTouch(event.touches) });
    };
    const onTouchMove = (event: TouchEvent) => {
      dispatchTouch({
        type: 'touch-move',
        touch: singleTouch(event.touches),
        scrollable: element.scrollHeight > element.clientHeight,
        nestedScrollsUp: inputScrollsNestedElement(event.target, element, true),
        nestedScrollsDown: inputScrollsNestedElement(event.target, element, false),
      });
    };
    const onTouchEnd = (event: TouchEvent) => {
      dispatchTouch({
        type: 'touch-end',
        touch: singleTouch(event.changedTouches),
        scrollable: element.scrollHeight > element.clientHeight,
        nestedScrollsUp: inputScrollsNestedElement(event.target, element, true),
        nestedScrollsDown: inputScrollsNestedElement(event.target, element, false),
        controllerSawScroll: controller.hasActiveTouchGesture,
        scrollTop: element.scrollTop,
        nativeScrollEnd,
      });
    };
    const onTouchCancel = () => {
      dispatchTouch({
        type: 'touch-cancel',
        controllerSawScroll: controller.hasActiveTouchGesture,
        scrollTop: element.scrollTop,
        nativeScrollEnd,
      });
    };
    const onOutsideInput = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) {
        clearWheelEndTimer();
        dispatchTouch({ type: 'cancel-all', notifyControllerCancel: true });
        controller.resetReaderInput();
      }
    };
    element.addEventListener('scroll', onScrollEvent, { passive: true });
    element.addEventListener('scrollend', onNativeScrollEnd, { passive: true });
    element.addEventListener('wheel', onWheel, { passive: true });
    element.addEventListener('pointerdown', onPointerDown, { passive: true });
    const touchOptions = { passive: true, capture: true };
    element.addEventListener('touchstart', onTouchStart, touchOptions);
    element.addEventListener('touchmove', onTouchMove, touchOptions);
    element.addEventListener('touchend', onTouchEnd, touchOptions);
    element.addEventListener('touchcancel', onTouchCancel, touchOptions);
    ownerDocument.addEventListener('pointerup', onPointerUp, true);
    ownerDocument.addEventListener('pointercancel', onPointerUp, true);
    ownerDocument.addEventListener('pointermove', onPointerMove, { passive: true, capture: true });
    const ownerWindow = ownerDocument.defaultView;
    ownerWindow?.addEventListener('blur', onWindowBlur);
    ownerDocument.addEventListener('keydown', onKeyDown);
    ownerDocument.addEventListener('focusin', onOutsideInput, true);
    ownerDocument.addEventListener('pointerdown', onOutsideInput, true);
    ownerDocument.addEventListener('beforeinput', onOutsideInput, true);
    return () => {
      cancelTouchRef.current = null;
      clearWheelEndTimer();
      dispatchTouch({ type: 'cancel-all' });
      element.removeEventListener('scroll', onScrollEvent);
      element.removeEventListener('scrollend', onNativeScrollEnd);
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('touchstart', onTouchStart, touchOptions);
      element.removeEventListener('touchmove', onTouchMove, touchOptions);
      element.removeEventListener('touchend', onTouchEnd, touchOptions);
      element.removeEventListener('touchcancel', onTouchCancel, touchOptions);
      ownerDocument.removeEventListener('pointerup', onPointerUp, true);
      ownerDocument.removeEventListener('pointercancel', onPointerUp, true);
      ownerDocument.removeEventListener('pointermove', onPointerMove, true);
      ownerWindow?.removeEventListener('blur', onWindowBlur);
      ownerDocument.removeEventListener('keydown', onKeyDown);
      ownerDocument.removeEventListener('focusin', onOutsideInput, true);
      ownerDocument.removeEventListener('pointerdown', onOutsideInput, true);
      ownerDocument.removeEventListener('beforeinput', onOutsideInput, true);
    };
  }, [controller, scrollElement, sessionId]);

  const setViewport = useCallback((element: HTMLDivElement | null) => {
    viewportRef.current = element;
    setScrollElement(element);
  }, []);

  const ready = initialWindowReady && revealed;
  const preserveDisclosure = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>('[data-conversation-disclosure]');
    const viewport = viewportRef.current;
    if (!button || !viewport || button.closest('[data-conversation-scroll-engine]') !== viewport)
      return;
    // Links inside a tool header open the file rather than toggling the body.
    if (
      event.target.closest('a, [role="button"]')?.closest('[data-conversation-disclosure]') ===
      button
    )
      return;
    const row = closestRow(button);
    if (!row) return;
    const rowKey = row.key;
    const viewportRect = viewport.getBoundingClientRect();
    const scale = viewport.clientHeight > 0 ? viewportRect.height / viewport.clientHeight : 1;
    if (!(scale > 0)) return;
    const rowRect = row.element.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    pendingDisclosureReveal.current =
      isMobile && button.getAttribute('aria-expanded') === 'false' ? { button, rowKey } : null;
    controller.preserveDisclosure(rowKey, (buttonRect.top - rowRect.top) / scale);
  };
  return (
    <div
      ref={setViewport}
      data-message-selection-scroll=""
      data-conversation-scroll-engine=""
      data-window-session-stream-ready={ready ? sessionId : undefined}
      className={viewportClassName}
      style={viewportStyle}
      onClickCapture={preserveDisclosure}
    >
      {/* The rows container: the engine sets its height (the scroll extent)
          imperatively and it clips in the block direction, so no row can
          change the scroll range behind the engine's back. It stays the
          viewport's first child: the view measures item offsets from it. */}
      <div
        ref={containerRef}
        style={{ position: 'relative', width: '100%', overflowY: 'clip', overflowAnchor: 'none' }}
      >
        {plan.indices.map((index, position) => {
          const element = renderRow(index);
          if (!element) return null;
          return (
            <EngineRowItem
              key={plan.keys[position]}
              rowKey={plan.keys[position]!}
              Item={item}
              index={index}
              top={plan.offsets[position]!}
              register={registerRow}
            >
              {element}
            </EngineRowItem>
          );
        })}
      </div>
      <div ref={spacerRef} aria-hidden data-conversation-reply-room="" />
      {trailing}
    </div>
  );
}
