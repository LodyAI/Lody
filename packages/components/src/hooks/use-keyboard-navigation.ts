import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSetAtom, useStore } from 'jotai';
import {
  sidebarNavCallbacksAtom,
  sidebarNavItemsAtom,
  type SidebarNavItem,
} from '@/atoms/focus-layer';
import {
  MAX_SIDEBAR_SHORTCUT_SLOTS,
  getVisibleSidebarShortcutSessionIds,
} from '@/atoms/sidebar-shortcuts';
import { toggleNavigationSidebarAtom } from '@/atoms/layout-state';
import {
  commands,
  getCommandKeybindings,
  isPreviewFocusCaptured,
  useCommand,
  type ShortcutCommandId,
} from '@/lib/commands';
import { useFocusScopeSwitcher } from '@/ui/focus-scope';
import { useIsMobile } from './use-mobile';
import { useSidebarShortcutHold } from './use-sidebar-shortcut-hold';

export type { SidebarNavItem } from '@/atoms/focus-layer';

function isTextInputActive(): boolean {
  const element = document.activeElement;
  return (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLElement && element.isContentEditable)
  );
}

function isPopupOpen(): boolean {
  return (
    document.querySelector('[role="dialog"][data-state="open"]') !== null ||
    document.querySelector('[role="dialog"][data-open]') !== null ||
    document.querySelector('[role="alertdialog"][data-open]') !== null ||
    document.querySelector('[role="menu"]') !== null
  );
}

/** App-level navigation commands plus the single global focus-scope switcher. */
export function useKeyboardNavigation(): void {
  const { t } = useTranslation();
  const toggleNavigationSidebar = useSetAtom(toggleNavigationSidebarAtom);
  const isMobile = useIsMobile();

  // Read at key time, never subscribed: this hook lives in the workspace layout,
  // and the sidebar republishes its rows whenever any session changes, which
  // would re-render the whole layout (every sidebar row) for nothing.
  const store = useStore();
  const getCallbacks = useCallback(() => store.get(sidebarNavCallbacksAtom), [store]);

  const getVisibleSessionIds = useCallback(
    () =>
      store
        .get(sidebarNavItemsAtom)
        .filter((item): item is SidebarNavItem & { kind: 'session' } => item.kind === 'session')
        .map((item) => item.sessionId),
    [store]
  );

  // Switching sessions renders the whole conversation synchronously, which
  // outlasts the keyboard repeat interval: holding the shortcut queues presses
  // faster than they can be painted, and every queued one pays a full render
  // nobody ever sees. `frameRef` is the "a paint is still owed" flag — while it
  // is set, a press only advances the target, and the pending frame navigates to
  // wherever the burst got to. One navigation per painted frame, so a lone press
  // keeps its immediate response and a held key moves as fast as it can render.
  const pendingSessionRef = useRef<string | null>(null);
  const navigatedSessionRef = useRef<string | null>(null);
  const frameRef = useRef<number | null>(null);

  const abandonBurst = useCallback(() => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    pendingSessionRef.current = null;
    navigatedSessionRef.current = null;
  }, []);

  /**
   * The target a queued burst may still act on, or `null` once the burst has
   * stopped owning the selection.
   *
   * A keyboard burst is only ever an offset from its OWN last navigation, so it
   * has to yield the moment anything else moves the selection. A sidebar click
   * leaves the route somewhere the burst did not put it; a workspace switch does
   * that and replaces the visible rows underneath it. Carrying a stale id into
   * the queued frame would overwrite the user's choice, or hand
   * `onNavigateToSession` a session id from the previous workspace and build a
   * route the target workspace has no session for.
   */
  const claimBurstTarget = useCallback(
    (sessionIds: readonly string[]): string | null => {
      const target = pendingSessionRef.current;
      if (target === null) return null;
      const callbacks = getCallbacks();
      if (!callbacks) return null;
      if (callbacks.getSelectedSessionId() !== navigatedSessionRef.current) return null;
      return sessionIds.includes(target) ? target : null;
    },
    [getCallbacks]
  );

  const flushSessionNavigation = useCallback(() => {
    const callbacks = getCallbacks();
    const target = pendingSessionRef.current;
    if (!callbacks || target === null) {
      frameRef.current = null;
      return;
    }
    navigatedSessionRef.current = target;
    callbacks.onNavigateToSession(target);
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      // Re-validate before acting: the paint we were waiting on is also the
      // window in which a click or a workspace switch can land.
      if (claimBurstTarget(getVisibleSessionIds()) === null) {
        abandonBurst();
        return;
      }
      // The burst moved on while this navigation rendered; take the latest.
      if (pendingSessionRef.current !== navigatedSessionRef.current) flushSessionNavigation();
    });
  }, [abandonBurst, claimBurstTarget, getCallbacks, getVisibleSessionIds]);

  useEffect(() => () => abandonBurst(), [abandonBurst]);

  const navigateVisibleSession = useCallback(
    (direction: 'previous' | 'next') => {
      const callbacks = getCallbacks();
      if (!callbacks) return;
      const sessionIds = getVisibleSessionIds();
      if (sessionIds.length === 0) return;

      // Continue the burst only while it still owns the selection. Otherwise it
      // is dead: drop its queued frame and start again from wherever the route
      // actually is, so this press gets the ordinary immediate response.
      const burstTarget = claimBurstTarget(sessionIds);
      if (burstTarget === null) abandonBurst();
      const anchorId = burstTarget ?? callbacks.getSelectedSessionId();
      const currentIndex = anchorId ? sessionIds.indexOf(anchorId) : -1;
      const nextIndex =
        direction === 'previous'
          ? Math.max(0, currentIndex - 1)
          : Math.min(sessionIds.length - 1, currentIndex + 1);
      const nextId = sessionIds[nextIndex];
      if (!nextId || nextId === anchorId) return;
      pendingSessionRef.current = nextId;
      if (frameRef.current === null) flushSessionNavigation();
    },
    [abandonBurst, claimBurstTarget, flushSessionNavigation, getCallbacks, getVisibleSessionIds]
  );

  const getVisibleShortcutSessionIds = useCallback(
    () => getVisibleSidebarShortcutSessionIds(store.get(sidebarNavItemsAtom)),
    [store]
  );

  const canRevealShortcutOverlay = useCallback(
    () =>
      !isMobile &&
      !isPopupOpen() &&
      getCallbacks() !== null &&
      getVisibleShortcutSessionIds().length > 0,
    [getCallbacks, getVisibleShortcutSessionIds, isMobile]
  );

  useSidebarShortcutHold({
    enabled: !isMobile,
    canReveal: canRevealShortcutOverlay,
  });

  const navigateToVisibleSlot = useCallback(
    (slot: number) => {
      const callbacks = getCallbacks();
      if (!callbacks) return;
      const targetId = getVisibleShortcutSessionIds()[slot - 1];
      if (!targetId) return;
      abandonBurst();
      if (callbacks.getSelectedSessionId() === targetId) return;
      callbacks.onNavigateToSession(targetId);
    },
    [abandonBurst, getCallbacks, getVisibleShortcutSessionIds]
  );

  const canNavigateToVisibleSlotRef = useRef<(slot: number) => boolean>(() => false);
  canNavigateToVisibleSlotRef.current = (slot: number) =>
    !isMobile &&
    !isPopupOpen() &&
    getCallbacks() !== null &&
    getVisibleShortcutSessionIds().length >= slot;
  const navigateToVisibleSlotRef = useRef(navigateToVisibleSlot);
  navigateToVisibleSlotRef.current = navigateToVisibleSlot;

  useEffect(() => {
    const disposers: Array<() => void> = [];
    for (let slot = 1; slot <= MAX_SIDEBAR_SHORTCUT_SLOTS; slot += 1) {
      const id = `session.switchToVisible${slot}` as ShortcutCommandId;
      disposers.push(
        commands.register({
          id,
          titleKey: `commands.session.switchToVisible${slot}`,
          title: t(`commands.session.switchToVisible${slot}`, `Switch to Session ${slot}`),
          category: 'Navigation',
          keybindings: getCommandKeybindings(id),
          paletteVisibility: 'searchOnly',
          when: () => canNavigateToVisibleSlotRef.current(slot),
          run: () => navigateToVisibleSlotRef.current(slot),
        })
      );
    }
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [t]);

  useFocusScopeSwitcher({ enabled: !isMobile });

  useCommand({
    id: 'sidebar.toggle',
    title: t('commands.sidebar.toggle', 'Toggle Sidebar'),
    category: 'View',
    keybindings: getCommandKeybindings('sidebar.toggle'),
    when: () => !isMobile,
    run: () => toggleNavigationSidebar(),
  });

  useCommand({
    id: 'session.previousVisible',
    title: t('commands.session.previousVisible', 'Switch to Previous Session'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('session.previousVisible'),
    when: () =>
      !isMobile && !isPopupOpen() && getCallbacks() !== null && getVisibleSessionIds().length > 0,
    run: () => navigateVisibleSession('previous'),
  });

  useCommand({
    id: 'session.nextVisible',
    title: t('commands.session.nextVisible', 'Switch to Next Session'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('session.nextVisible'),
    when: () =>
      !isMobile && !isPopupOpen() && getCallbacks() !== null && getVisibleSessionIds().length > 0,
    run: () => navigateVisibleSession('next'),
  });

  useEffect(() => {
    if (isMobile) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        isPreviewFocusCaptured() ||
        event.key !== 'c' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isTextInputActive() ||
        isPopupOpen()
      ) {
        return;
      }
      const callbacks = getCallbacks();
      if (!callbacks) return;
      event.preventDefault();
      callbacks.onNavigateToNewSession();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [getCallbacks, isMobile]);
}
