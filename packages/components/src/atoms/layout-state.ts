import { atom } from 'jotai';
import { isSessionWindow } from '@/lib/desktop-window';
import { botModeFeatureEnabledAtom } from './settings';
import { sidebarCollapsedAtom, todayPinnedAtom } from './sidebar-state';

/**
 * Zen is a transient visibility override for the current app window. The
 * persisted sidebar preferences remain untouched during a hide/restore cycle.
 * Toggling an already fully collapsed layout explicitly reveals its sidebars.
 */
export const zenLayoutModeAtom = atom(false);

/** The mounted desktop Session publishes its panel; null on surfaces without one. */
export const zenRightPanelAtom = atom<{
  open: boolean;
  reveal: () => void;
} | null>(null);

export const navigationSidebarHiddenAtom = atom(
  (get) => get(zenLayoutModeAtom) || get(sidebarCollapsedAtom)
);

/**
 * Whether the desktop renderer is in its compact presentation: the desktop
 * layout family at a viewport below MOBILE_LAYOUT_BREAKPOINT. Written only by
 * `syncCompactDesktopLayoutAtom` (a mounted layout bridges the viewport hook
 * into atom state); always false while the mobile renderer is active.
 */
export const compactDesktopLayoutAtom = atom(false);

/**
 * Ephemeral auto-hide marker: the nav sidebar was on screen when compact
 * started, so it was suppressed rather than left covering a narrow window.
 * An explicit sidebar action clears it, and leaving compact clears it too —
 * `sidebarCollapsedAtom`, the persisted preference, is never rewritten for
 * presentation reasons.
 */
export const compactSidebarSuppressedAtom = atom(false);

/**
 * True while a full-page rail destination (Today, Pull Requests, Schedules,
 * Archive) is active in the desktop rail shell, hiding the secondary list
 * without modifying the user's persisted `sidebarCollapsedAtom`.
 */
export const railFullPageActiveAtom = atom(false);

/**
 * Effective on-screen visibility of the nav sidebar: the persisted/zen state
 * minus compact auto-suppression and full-page rail overrides. Surfaces use
 * this (not `navigationSidebarHiddenAtom`) for expand affordances and chrome
 * insets so they respond to what is actually on screen.
 */
export const navigationSidebarVisibleAtom = atom(
  (get) =>
    !get(navigationSidebarHiddenAtom) &&
    !(get(compactDesktopLayoutAtom) && get(compactSidebarSuppressedAtom)) &&
    !get(railFullPageActiveAtom)
);

/**
 * The navigation rail is on screen. It outlives a collapsed list, except in Zen
 * and in a conversation's own window, which starts without navigation.
 */
export const navigationRailShownAtom = atom(
  (get) =>
    get(botModeFeatureEnabledAtom) &&
    !get(zenLayoutModeAtom) &&
    (!get(navigationSidebarHiddenAtom) || !isSessionWindow())
);

/** The rail stands in the layout; compact shows it only inside the navigation dialog. */
export const navigationRailBesidePageAtom = atom(
  (get) => get(navigationRailShownAtom) && !get(compactDesktopLayoutAtom)
);

/** Pinned Today shows as a column (never in the compact layout). */
export const todayColumnShownAtom = atom(
  (get) => get(todayPinnedAtom) && !get(compactDesktopLayoutAtom)
);

/**
 * The main page reaches the window's left edge: the sidebar is hidden and no
 * pinned Today column stands in front of it. Only then does a page carry the
 * sidebar toggle and Back/Forward; with Today pinned, its column carries them
 * instead. Room for the macOS window buttons is a separate question, because the
 * rail may hold them: `useMacWindowControlsOverPage`.
 */
export const mainPageAtWindowEdgeAtom = atom(
  (get) => !get(navigationSidebarVisibleAtom) && !get(todayColumnShownAtom)
);

/**
 * Viewport → state bridge for the compact desktop presentation. Entering
 * compact auto-hides a visible sidebar instead of letting it cover the
 * window; leaving compact restores whatever the persisted sidebar state says.
 */
export const syncCompactDesktopLayoutAtom = atom(null, (get, set, compact: boolean) => {
  if (get(compactDesktopLayoutAtom) === compact) return;
  set(compactDesktopLayoutAtom, compact);
  if (compact) {
    if (!get(navigationSidebarHiddenAtom)) set(compactSidebarSuppressedAtom, true);
  } else {
    set(compactSidebarSuppressedAtom, false);
  }
});

export type ZenAwarePanelState = {
  zenMode: boolean;
  panelOpen: boolean;
};

/** A panel toggle made during Zen means "leave Zen and reveal this panel". */
export function getZenAwarePanelToggleState({
  zenMode,
  panelOpen,
}: ZenAwarePanelState): ZenAwarePanelState {
  return {
    zenMode: false,
    panelOpen: zenMode ? true : !panelOpen,
  };
}

export const toggleZenLayoutModeAtom = atom(null, (get, set) => {
  const rightPanel = get(zenRightPanelAtom);
  // A fully collapsed layout already looks like Zen. Reveal it on the first press,
  // including after navigating in Zen to a Session whose panel was closed.
  if (get(sidebarCollapsedAtom) && !rightPanel?.open) {
    set(zenLayoutModeAtom, false);
    set(sidebarCollapsedAtom, false);
    rightPanel?.reveal();
    return;
  }
  set(zenLayoutModeAtom, !get(zenLayoutModeAtom));
});

export const showNavigationSidebarAtom = atom(null, (_get, set) => {
  set(zenLayoutModeAtom, false);
  set(compactSidebarSuppressedAtom, false);
  set(sidebarCollapsedAtom, false);
});

export const toggleNavigationSidebarAtom = atom(null, (get, set) => {
  const next = getZenAwarePanelToggleState({
    zenMode: get(zenLayoutModeAtom),
    // Effective visibility: while compact auto-hide is in effect, toggling
    // reveals the sidebar overlay rather than collapsing it one level deeper.
    panelOpen: get(navigationSidebarVisibleAtom),
  });
  set(zenLayoutModeAtom, next.zenMode);
  set(compactSidebarSuppressedAtom, false);
  set(sidebarCollapsedAtom, !next.panelOpen);
});
