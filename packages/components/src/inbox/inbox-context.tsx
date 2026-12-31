import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { INBOX_PEEK_DURATION_MS, InboxSourceStore, summarizeInboxItems } from './model';
import type { InboxController, InboxFilter, InboxItem, InboxOpenOptions } from './types';

export type InboxActions = Pick<
  InboxController,
  'open' | 'close' | 'toggle' | 'setFilter' | 'focusItem' | 'dismissPeek' | 'setPeekHovered'
>;

const InboxStoreContext = createContext<InboxSourceStore | null>(null);
const InboxActionsContext = createContext<InboxActions | null>(null);
const InboxControllerContext = createContext<InboxController | null>(null);

/**
 * Pure controller hook driving open/close state, category filters, inline
 * detail focus, and new-arrival Peek pop-in for urgent (`action`) items.
 * Mounting or switching `scopeKey` establishes a silent baseline so historical
 * items never replay Peek pop-ins.
 */
export function useInboxController(options: {
  scopeKey: string | null;
  items: readonly InboxItem[];
  readySourceIds?: ReadonlySet<string>;
  peekDurationMs?: number;
}): InboxController {
  const { scopeKey, items, readySourceIds, peekDurationMs = INBOX_PEEK_DURATION_MS } = options;
  const [isOpen, setIsOpen] = useState(false);
  const [activeFilter, setActiveFilter] = useState<InboxFilter>('all');
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [peekItemId, setPeekItemId] = useState<string | null>(null);
  const [peekHovered, setPeekHovered] = useState(false);

  const isOpenRef = useRef(false);
  const seenBySourceRef = useRef<Map<string, Set<string>>>(new Map());
  const seenScopeRef = useRef<string | null>(scopeKey);

  useEffect(() => {
    if (seenScopeRef.current !== scopeKey) {
      seenScopeRef.current = scopeKey;
      seenBySourceRef.current = new Map();
      isOpenRef.current = false;
      setIsOpen(false);
      setActiveFilter('all');
      setFocusedItemId(null);
      setPeekItemId(null);
      setPeekHovered(false);
    }
  }, [scopeKey]);

  const summary = useMemo(() => summarizeInboxItems(items), [items]);

  // Establish one silent baseline per ready source so mounting, hydrating, or
  // navigating into a route never replays historical Peeks. Any urgent ('action')
  // item arriving in an already-baselined source pops into the Peek pill.
  useEffect(() => {
    const seenBySource = seenBySourceRef.current;
    const actionItemsBySource = new Map<string, InboxItem[]>();
    for (const item of summary.actionItems) {
      const list = actionItemsBySource.get(item.sourceId);
      if (list) list.push(item);
      else actionItemsBySource.set(item.sourceId, [item]);
    }

    const activeReadySources = new Set<string>(readySourceIds ?? []);
    if (!readySourceIds) {
      for (const sourceId of actionItemsBySource.keys()) {
        activeReadySources.add(sourceId);
      }
      if (items.length === 0 && seenBySource.size === 0) {
        return;
      }
    }

    let newestAnnounceable: string | null = null;
    for (const sourceId of activeReadySources) {
      const sourceActions = actionItemsBySource.get(sourceId) ?? [];
      const seen = seenBySource.get(sourceId);
      if (!seen) {
        seenBySource.set(sourceId, new Set(sourceActions.map((item) => item.id)));
        continue;
      }
      for (const item of sourceActions) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          if (!item.suppressedFromPeek && newestAnnounceable === null) {
            newestAnnounceable = item.id;
          }
        }
      }
    }

    if (newestAnnounceable) {
      setPeekItemId(newestAnnounceable);
    }
  }, [items.length, readySourceIds, summary.actionItems]);

  const peekItem = useMemo<InboxItem | null>(() => {
    if (isOpen || !peekItemId) return null;
    const found = summary.actionItems.find((item) => item.id === peekItemId) ?? null;
    if (!found || found.suppressedFromPeek) return null;
    return found;
  }, [isOpen, peekItemId, summary.actionItems]);

  useEffect(() => {
    if (!peekItem || peekHovered) return undefined;
    const timer = setTimeout(() => setPeekItemId(null), peekDurationMs);
    return () => clearTimeout(timer);
  }, [peekDurationMs, peekHovered, peekItem]);

  const focusedItem = useMemo<InboxItem | null>(() => {
    if (!focusedItemId) return null;
    const match = items.find((item) => item.id === focusedItemId) ?? null;
    return match?.renderDetail ? match : null;
  }, [focusedItemId, items]);

  // If the currently focused detail item resolves/disappears, gracefully step
  // back to the Inbox list (or another current-context detail if one awaits).
  useEffect(() => {
    if (focusedItemId && !focusedItem) {
      setFocusedItemId(null);
    }
  }, [focusedItem, focusedItemId]);

  const open = useCallback((opts?: InboxOpenOptions) => {
    setPeekItemId(null);
    setPeekHovered(false);
    if (opts?.filter) setActiveFilter(opts.filter);
    if (opts && 'itemId' in opts) {
      setFocusedItemId(opts.itemId ?? null);
    }
    isOpenRef.current = true;
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    isOpenRef.current = false;
    setIsOpen(false);
    setFocusedItemId(null);
  }, []);

  const toggle = useCallback(() => {
    setPeekItemId(null);
    setPeekHovered(false);
    const nextOpen = !isOpenRef.current;
    isOpenRef.current = nextOpen;
    if (!nextOpen) {
      setFocusedItemId(null);
    }
    setIsOpen(nextOpen);
  }, []);

  const dismissPeek = useCallback(() => {
    setPeekItemId(null);
    setPeekHovered(false);
  }, []);

  const focusItem = useCallback((itemId: string | null) => {
    setFocusedItemId(itemId);
  }, []);

  return useMemo<InboxController>(
    () => ({
      items,
      ...summary,
      isOpen,
      activeFilter,
      focusedItemId: focusedItem?.id ?? null,
      focusedItem,
      peekItem,
      open,
      close,
      toggle,
      setFilter: setActiveFilter,
      focusItem,
      dismissPeek,
      setPeekHovered,
    }),
    [
      activeFilter,
      close,
      dismissPeek,
      focusItem,
      focusedItem,
      isOpen,
      items,
      open,
      peekItem,
      summary,
      toggle,
    ]
  );
}

/**
 * Workspace-scoped Inbox provider. Mount once near the workspace shell so any
 * background source or active route surface can contribute items via
 * `useRegisterInboxSource` and any UI surface can consume via `useInbox`.
 */
export function InboxProvider({
  scopeKey,
  peekDurationMs,
  children,
}: {
  scopeKey: string | null;
  peekDurationMs?: number;
  children: ReactNode;
}) {
  const storeRef = useRef<InboxSourceStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = new InboxSourceStore();
  }
  const store = storeRef.current;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const controller = useInboxController({
    scopeKey,
    items: snapshot.items,
    readySourceIds: snapshot.readySourceIds,
    peekDurationMs,
  });

  const actions = useMemo<InboxActions>(
    () => ({
      open: controller.open,
      close: controller.close,
      toggle: controller.toggle,
      setFilter: controller.setFilter,
      focusItem: controller.focusItem,
      dismissPeek: controller.dismissPeek,
      setPeekHovered: controller.setPeekHovered,
    }),
    [
      controller.close,
      controller.dismissPeek,
      controller.focusItem,
      controller.open,
      controller.setFilter,
      controller.setPeekHovered,
      controller.toggle,
    ]
  );

  return (
    <InboxStoreContext.Provider value={store}>
      <InboxActionsContext.Provider value={actions}>
        <InboxControllerContext.Provider value={controller}>
          {children}
        </InboxControllerContext.Provider>
      </InboxActionsContext.Provider>
    </InboxStoreContext.Provider>
  );
}

/**
 * Returns the referentially stable Inbox action callbacks without subscribing
 * to Inbox item or UI-state updates.
 */
export function useInboxActions(): InboxActions {
  const actions = useContext(InboxActionsContext);
  if (!actions) {
    throw new Error('useInboxActions must be used within an InboxProvider');
  }
  return actions;
}

/** Returns the active Inbox controller, or null outside an InboxProvider. */
export function useOptionalInbox(): InboxController | null {
  return useContext(InboxControllerContext);
}

/** Returns the active Inbox controller; throws if mounted outside InboxProvider. */
export function useInbox(): InboxController {
  const controller = useContext(InboxControllerContext);
  if (!controller) {
    throw new Error('useInbox must be used within an InboxProvider');
  }
  return controller;
}

/**
 * Declaratively registers a live Inbox source into the nearest InboxProvider.
 * Subscribes only to the stable store reference, so Inbox UI state changes
 * (open/close, filters, peek) never trigger source re-renders or re-registrations.
 * Safe no-op when rendered outside an InboxProvider (e.g. isolated stories/tests).
 */
export function useRegisterInboxSource(
  sourceId: string,
  items: readonly InboxItem[],
  options?: {
    readonly enabled?: boolean;
    readonly ready?: boolean;
    readonly replacesDedupeKeys?: readonly string[];
  }
): boolean {
  const store = useContext(InboxStoreContext);
  const enabled = options?.enabled ?? true;
  const ready = options?.ready ?? true;
  const replacesDedupeKeys = options?.replacesDedupeKeys;

  useEffect(() => {
    if (!store) return undefined;
    if (!enabled) {
      store.removeSource(sourceId);
      return undefined;
    }
    store.setSource({
      sourceId,
      items,
      ready,
      replacesDedupeKeys,
    });
    return undefined;
  }, [enabled, items, ready, replacesDedupeKeys, sourceId, store]);

  useEffect(() => {
    if (!store) return undefined;
    return () => {
      store.removeSource(sourceId);
    };
  }, [sourceId, store]);

  return store !== null;
}
