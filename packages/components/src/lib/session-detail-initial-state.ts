import type { SessionId } from '@lody/shared';
import {
  readStoredLastActiveTabState,
  type PersistedLastActiveTabState,
  type PersistedSidePanelState,
  type PersistedViewerTab,
} from './session-draft-tabs';
import { parseSessionTabSearch } from './session-tab-url';

const DEFAULT_SIDE_PANEL_STATE: PersistedSidePanelState = {
  open: false,
  instances: [],
  tabOrder: [],
  activeTabId: null,
  split: null,
};

export type SessionDetailInitialTabState = {
  readonly viewerTabs: PersistedViewerTab[];
  readonly activeViewerTabId: string | null;
  readonly sidePanel: PersistedSidePanelState;
};

export type SessionDetailInitialTabStateOptions = {
  /**
   * Mobile shows ONE active surface: an explicit conversation deep link
   * (`?tab=session:<id>` / `?tab=draft:<id>`) must not arrive under a
   * restored full-screen viewer, so the viewer restores as an open-but-idle
   * tab there. Desktop viewers live in the side panel and stay active.
   */
  readonly oneActiveSurface?: boolean;
  readonly readPersistedState?: (parentSessionId: SessionId) => PersistedLastActiveTabState | null;
};

/**
 * Per-session local UI restored on entering `SessionDetail`. The active
 * conversation tab is NOT part of this state: the `?tab` search value owns it,
 * and the session route's entry restoration fills an absent value in before
 * this component renders. Local storage owns the side panel and viewer tabs,
 * so they restore regardless of how `?tab` arrived (restored or deep link).
 */
export const getSessionDetailInitialTabState = (
  parentSessionId: SessionId,
  urlTab?: string,
  options: SessionDetailInitialTabStateOptions = {}
): SessionDetailInitialTabState => {
  const persistedState =
    options.readPersistedState?.(parentSessionId) ?? readStoredLastActiveTabState(parentSessionId);
  const viewerTab = persistedState?.viewerTab ?? null;
  const viewerTabs =
    persistedState?.viewerTabs && persistedState.viewerTabs.length > 0
      ? persistedState.viewerTabs
      : viewerTab
        ? [viewerTab]
        : [];
  const parsedUrlTab = parseSessionTabSearch(urlTab);
  const urlNamesConversationTab =
    parsedUrlTab.kind === 'session' ||
    parsedUrlTab.kind === 'draft' ||
    parsedUrlTab.kind === 'empty';

  const sidePanel = persistedState?.sidePanel ?? DEFAULT_SIDE_PANEL_STATE;
  const activeSidePanelViewerId =
    sidePanel.activeTabId && viewerTabs.some((tab) => tab.id === sidePanel.activeTabId)
      ? sidePanel.activeTabId
      : null;
  // On desktop, keep restored viewer selection mutually exclusive with a
  // non-viewer sidePanel.activeTabId; on mobile (oneActiveSurface), viewers
  // live outside the side panel so legacy viewerTab still restores independently.
  const restoredViewerId =
    activeSidePanelViewerId ??
    (options.oneActiveSurface || !sidePanel.activeTabId ? (viewerTab?.id ?? null) : null);

  return {
    viewerTabs,
    activeViewerTabId:
      options.oneActiveSurface && urlNamesConversationTab ? null : restoredViewerId,
    sidePanel,
  };
};
