import type { SessionId } from '@lody/shared';
import { atom } from 'jotai';
import { getBotThreadPanelTabId } from './bot-thread-model';

/** The panels every Bot has. They cannot be closed. */
export const BOT_TASK_BOARD_PANEL_TAB_ID = 'bot-task-board';
export const BOT_CONNECTORS_PANEL_TAB_ID = 'bot-connectors';
export const BOT_MEMORY_PANEL_TAB_ID = 'bot-memory';

const SESSION_PANEL_TAB_PREFIX = 'session:';

export const getPanelSessionTabId = (sessionId: SessionId): string =>
  `${SESSION_PANEL_TAB_PREFIX}${sessionId}`;

export const parsePanelSessionTabId = (tabId: string | null): SessionId | null =>
  tabId?.startsWith(SESSION_PANEL_TAB_PREFIX)
    ? (tabId.slice(SESSION_PANEL_TAB_PREFIX.length) as SessionId)
    : null;

export type BotViewerTab =
  | {
      id: string;
      type: 'pr';
      repoFullName: string;
      prNumber: number;
      ownerSessionId: SessionId | null;
      label: string;
    }
  | {
      id: string;
      type: 'url';
      url: string;
      label: string;
    }
  | {
      id: string;
      type: 'file';
      filePath: string;
      startLine?: number;
      endLine?: number;
      sessionId: SessionId;
      label: string;
    }
  | {
      id: string;
      type: 'preview';
      previewKind: 'web' | 'ios_simulator';
      sessionId: SessionId;
      url?: string;
      label: string;
    };

export type BotThreadTab = { readonly threadRootId: string; readonly previewHint?: string };

export type BotSidePanelState = {
  /** The Bot conversation the threads belong to; "New chat" replaces it. */
  readonly conversationId: string;
  readonly open: boolean;
  readonly activeTabId: string;
  readonly threads: readonly BotThreadTab[];
  readonly sessionIds: readonly SessionId[];
  readonly viewers: readonly BotViewerTab[];
};

const createBotSidePanelState = (conversationId: string): BotSidePanelState => ({
  conversationId,
  open: false,
  activeTabId: BOT_TASK_BOARD_PANEL_TAB_ID,
  threads: [],
  sessionIds: [],
  viewers: [],
});

/**
 * The remembered panel as the Bot's current conversation sees it. Threads quote
 * messages of one conversation, so they end with it; opened Sessions and viewers
 * are independent of it and stay.
 */
export function resolveBotSidePanelState(
  stored: BotSidePanelState | undefined,
  conversationId: string
): BotSidePanelState {
  if (!stored) return createBotSidePanelState(conversationId);
  // The conversation is briefly unknown while its metadata loads.
  if (!conversationId || stored.conversationId === conversationId) return stored;
  if (!stored.conversationId) return { ...stored, conversationId };
  return {
    ...stored,
    conversationId,
    threads: [],
    activeTabId: stored.threads.some(
      (thread) => getBotThreadPanelTabId(thread.threadRootId) === stored.activeTabId
    )
      ? BOT_TASK_BOARD_PANEL_TAB_ID
      : stored.activeTabId,
  };
}

/** Closeable tab ids in the order the tab bar shows them. */
const closeableTabIds = (state: BotSidePanelState): string[] => [
  ...state.threads.map((thread) => getBotThreadPanelTabId(thread.threadRootId)),
  ...state.sessionIds.map(getPanelSessionTabId),
  ...state.viewers.map((viewer) => viewer.id),
];

const focusTab = (state: BotSidePanelState, activeTabId: string): BotSidePanelState => ({
  ...state,
  activeTabId,
  open: true,
});

/** Opens a conversation as a tab, or focuses the tab it already has. */
export function openBotPanelSession(
  state: BotSidePanelState,
  sessionId: SessionId
): BotSidePanelState {
  const next = focusTab(state, getPanelSessionTabId(sessionId));
  return state.sessionIds.includes(sessionId)
    ? next
    : { ...next, sessionIds: [...state.sessionIds, sessionId] };
}

export function openBotPanelThread(
  state: BotSidePanelState,
  threadRootId: string,
  previewHint?: string
): BotSidePanelState {
  const next = focusTab(state, getBotThreadPanelTabId(threadRootId));
  const existing = state.threads.find((thread) => thread.threadRootId === threadRootId);
  if (!existing) {
    return {
      ...next,
      threads: [...state.threads, { threadRootId, ...(previewHint ? { previewHint } : {}) }],
    };
  }
  if (!previewHint || existing.previewHint) return next;
  return {
    ...next,
    threads: state.threads.map((thread) =>
      thread === existing ? { ...thread, previewHint } : thread
    ),
  };
}

export function openBotPanelViewer(
  state: BotSidePanelState,
  viewer: BotViewerTab
): BotSidePanelState {
  const next = focusTab(state, viewer.id);
  return state.viewers.some((existing) => existing.id === viewer.id)
    ? next
    : { ...next, viewers: [...state.viewers, viewer] };
}

/** Closing the focused tab moves to its neighbour, then back to the tasks. */
export function closeBotPanelTab(state: BotSidePanelState, tabId: string): BotSidePanelState {
  const ids = closeableTabIds(state);
  const index = ids.indexOf(tabId);
  if (index === -1) return state;
  return {
    ...state,
    threads: state.threads.filter(
      (thread) => getBotThreadPanelTabId(thread.threadRootId) !== tabId
    ),
    sessionIds: state.sessionIds.filter((id) => getPanelSessionTabId(id) !== tabId),
    viewers: state.viewers.filter((viewer) => viewer.id !== tabId),
    activeTabId:
      state.activeTabId === tabId
        ? (ids[index + 1] ?? ids[index - 1] ?? BOT_TASK_BOARD_PANEL_TAB_ID)
        : state.activeTabId,
  };
}

export function renameBotPanelViewer(
  state: BotSidePanelState,
  tabId: string,
  title: string
): BotSidePanelState {
  const label = title.trim();
  const viewer = state.viewers.find((tab) => tab.id === tabId);
  if (!label || viewer?.type !== 'url' || viewer.label === label) return state;
  return {
    ...state,
    viewers: state.viewers.map((tab) => (tab === viewer ? { ...viewer, label } : tab)),
  };
}

export const botSidePanelKey = (workspaceId: string, botId: string): string =>
  `${workspaceId}:${botId}`;

const MAX_REMEMBERED_BOTS = 100;

/**
 * Each Bot's side panel for the life of the window, so leaving a Bot and coming
 * back finds the same tabs. Not persisted: a restart begins at the tasks.
 */
export const botSidePanelsAtom = atom<ReadonlyMap<string, BotSidePanelState>>(new Map());

export const updateBotSidePanelAtom = atom(
  null,
  (
    get,
    set,
    {
      key,
      conversationId,
      update,
    }: {
      key: string;
      conversationId: string;
      update: (state: BotSidePanelState) => BotSidePanelState;
    }
  ) => {
    const panels = get(botSidePanelsAtom);
    const stored = panels.get(key);
    const next = update(resolveBotSidePanelState(stored, conversationId));
    if (next === stored) return;
    const entries = new Map(panels);
    entries.delete(key);
    entries.set(key, next);
    for (const oldest of entries.keys()) {
      if (entries.size <= MAX_REMEMBERED_BOTS) break;
      entries.delete(oldest);
    }
    set(botSidePanelsAtom, entries);
  }
);
