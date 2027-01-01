import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SessionHistory } from '@lody/shared';
import {
  loadedStart,
  collectHydratedRange,
  acquireConversationDerivation,
  findLastIndex,
  resolveTailStart,
  subscribeOnFrame,
  isUnloadedTurnId,
  INDEX_SCALAR_KEYS,
  type ConversationDerivation,
  type ConversationView,
  type DeriveTurnFact,
  type TurnIndexRow,
} from '@/lib/conversation-view';
import { jsonValueEqual } from '@/lib/json-value-equal';

/**
 * React bindings for `ConversationView`.
 *
 * Every hook here re-renders through ONE subscription per view coalesced to
 * animation frames, and reads the view synchronously in render. Ranges are
 * explicit: a component that renders turns says which ones through
 * `useTurnRange`, and the view keeps them hydrated until the effect cleans up.
 */

const EMPTY_TURNS: readonly SessionHistory[] = [];
const EMPTY_ROWS: readonly TurnIndexRow[] = [];

/** The view's version, updated at most once per frame. -1 without a view. */
export function useConversationVersion(view: ConversationView | null | undefined): number {
  const subscribe = useCallback(
    (onChange: () => void) =>
      view ? subscribeOnFrame((listener) => view.subscribe(listener), onChange) : () => {},
    [view]
  );
  const read = useCallback(() => view?.version ?? -1, [view]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Keeps `[from, to)` hydrated while mounted. `extendToPrecedingUserTurn` also
 * pulls in the nearest user turn before `from` (bounded), which assistant
 * headers need for inherited run configuration.
 */
const LOAD_OLDER_BUSY_RETRY_DELAYS_MS = [100, 200, 400, 800] as const;

export function isTransientHistoryLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { code?: unknown }).code === 'busy';
}

export function useTurnRange(
  view: ConversationView | null | undefined,
  from: number,
  to: number,
  options: {
    extendToPrecedingUserTurn?: boolean;
    loadOlderAtStart?: boolean;
    /** Absolute viewport position used to decide whether the older edge is visible. */
    loadOlderAtPosition?: number;
  } = {}
): boolean {
  const extend = options.extendToPrecedingUserTurn === true;
  const loadOlderAtStart = options.loadOlderAtStart === true;
  const loadOlderAtPosition = options.loadOlderAtPosition;
  const [settled, setSettled] = useState<{
    view: ConversationView;
    from: number;
    to: number;
    extend: boolean;
  } | null>(null);
  useEffect(() => {
    if (!view || to <= from) return undefined;
    let range: ReturnType<ConversationView['acquireRange']> | undefined;
    let disposed = false;
    let loadingOlder = false;
    let structureWhileLoadingOlder = false;
    let triggeredCursorPrepend = false;
    let busyRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelBusyWait: (() => void) | undefined;
    const waitForBusyRetry = (delayMs: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (disposed) {
          resolve(false);
          return;
        }
        const finish = (proceed: boolean) => {
          if (busyRetryTimer !== undefined) {
            clearTimeout(busyRetryTimer);
            busyRetryTimer = undefined;
          }
          cancelBusyWait = undefined;
          resolve(proceed);
        };
        cancelBusyWait = () => finish(false);
        busyRetryTimer = setTimeout(() => finish(!disposed), delayMs);
      });
    const loadOlder = async () => {
      if (loadingOlder) {
        structureWhileLoadingOlder = true;
        return;
      }
      loadingOlder = true;
      let cursorRetries = 0;
      let busyRetries = 0;
      try {
        for (;;) {
          structureWhileLoadingOlder = false;
          const anchor = Math.max(0, Math.min(loadOlderAtPosition ?? from, view.turnCount));
          if (disposed || !shouldLoadOlder(view, loadOlderAtStart, anchor)) break;
          const hasSentinelHole =
            isUnloadedTurnId(view.index(anchor)?.id ?? '') ||
            isUnloadedTurnId(view.index(anchor - 1)?.id ?? '');
          if (!hasSentinelHole && triggeredCursorPrepend) break;
          const before = view.structureVersion;
          const beforeFirstId = view.index(0)?.id;
          let loaded: boolean | undefined;
          try {
            loaded = await view.loadOlder?.();
          } catch (error) {
            if (disposed) break;
            if (
              isTransientHistoryLoadError(error) &&
              busyRetries < LOAD_OLDER_BUSY_RETRY_DELAYS_MS.length
            ) {
              const delayMs = LOAD_OLDER_BUSY_RETRY_DELAYS_MS[busyRetries]!;
              busyRetries += 1;
              const proceed = await waitForBusyRetry(delayMs);
              if (!proceed || disposed) break;
              continue;
            }
            throw error;
          }
          busyRetries = 0;
          if (!hasSentinelHole) {
            if (loaded && view.index(0)?.id !== beforeFirstId) {
              triggeredCursorPrepend = true;
              break;
            }
            if (!view.hasMoreOlder) break;
            if (
              (structureWhileLoadingOlder || view.structureVersion !== before || !loaded) &&
              cursorRetries < 8
            ) {
              cursorRetries += 1;
              continue;
            }
            break;
          }
          if (!loaded && view.structureVersion === before && !structureWhileLoadingOlder) break;
        }
      } catch (error) {
        if (!disposed) console.error('Failed to load older conversation history', error);
      } finally {
        loadingOlder = false;
      }
      if (!disposed && structureWhileLoadingOlder && !triggeredCursorPrepend && view.hasMoreOlder) {
        structureWhileLoadingOlder = false;
        void loadOlder();
      }
    };
    const acquire = () => {
      const next = view.acquireRange(
        resolveRangeStart(view, from, extend),
        Math.min(view.turnCount, to)
      );
      range?.release();
      range = next;
      const settle = () => {
        if (!disposed && range === next) {
          setSettled((previous) =>
            previous?.view === view &&
            previous.from === from &&
            previous.to === to &&
            previous.extend === extend
              ? previous
              : { view, from, to, extend }
          );
        }
      };
      void next.ready.then(settle, (error) => {
        console.error('Failed to load conversation range', error);
        settle();
      });
    };
    const unsubscribe = view.subscribe((change) => {
      if (change.kind !== 'structure') return;
      acquire();
      void loadOlder();
    });
    acquire();
    void loadOlder();
    return () => {
      disposed = true;
      cancelBusyWait?.();
      unsubscribe();
      range?.release();
    };
  }, [view, from, to, extend, loadOlderAtPosition, loadOlderAtStart]);
  if (
    settled &&
    settled.view === view &&
    settled.from === from &&
    settled.to === to &&
    settled.extend === extend
  ) {
    return true;
  }
  // Already hydrated (a cached conversation reopening): ready in this render,
  // not one promise tick later, so its first frame is not a hidden one. The
  // effect above still takes the lease that keeps these turns hydrated.
  return !!view && to > from && isRangeHydrated(view, resolveRangeStart(view, from, extend), to);
}

function shouldLoadOlder(view: ConversationView, enabled: boolean, position: number): boolean {
  if (!enabled || !view.hasMoreOlder || !view.loadOlder) return false;
  const anchor = Math.max(0, Math.min(position, view.turnCount));
  if (anchor <= 2) return true;
  return isUnloadedTurnId(view.index(anchor - 1)?.id ?? '');
}

function resolveRangeStart(view: ConversationView, from: number, extend: boolean): number {
  let start = Math.max(0, from);
  if (extend && start > 0) {
    const scan = { turnCount: start, index: (i: number) => view.index(i) };
    const user = findLastIndex(scan, (row) => row.role === 'user', { limit: 50 });
    if (user >= 0) start = user;
  }
  return start;
}

function isRangeHydrated(view: ConversationView, from: number, to: number): boolean {
  const end = Math.min(view.turnCount, to);
  for (let i = from; i < end; i++) {
    const row = view.index(i);
    if (row && isUnloadedTurnId(row.id)) continue;
    if (!view.isHydrated(i)) return false;
  }
  return true;
}

/** One turn by id, hydrated while mounted. */
export function useTurn(
  view: ConversationView | null | undefined,
  turnId: string | null | undefined
): SessionHistory | undefined {
  useConversationVersion(view);
  const index = view && turnId ? view.indexOf(turnId) : -1;
  useTurnRange(view, index, index + 1);
  return index >= 0 ? view?.turn(index) : undefined;
}

type IndexRowsStore = {
  read(): readonly TurnIndexRow[];
  subscribe(listener: () => void): () => void;
};
const indexRowsStores = new WeakMap<ConversationView, Map<boolean, IndexRowsStore>>();

function indexRowEqual(left: TurnIndexRow, right: TurnIndexRow, includeSummary: boolean): boolean {
  if (INDEX_SCALAR_KEYS.some((key) => left[key] !== right[key])) return false;
  if (left.itemCount !== right.itemCount || left.planCount !== right.planCount) return false;
  // Compare descriptors without forcing deferred send-config projection.
  const a = Object.getOwnPropertyDescriptor(left, 'inputConfig');
  const b = Object.getOwnPropertyDescriptor(right, 'inputConfig');
  if (a?.get !== b?.get || a?.value !== b?.value) return false;
  return !includeSummary || jsonValueEqual(left.summary, right.summary);
}

function projectIndexRow(row: TurnIndexRow, includeSummary: boolean): TurnIndexRow {
  if (includeSummary) return row;
  const descriptors = Object.getOwnPropertyDescriptors(row);
  delete descriptors.summary;
  return Object.defineProperties({}, descriptors) as TurnIndexRow;
}

function indexRowsStore(view: ConversationView, includeSummary: boolean): IndexRowsStore {
  let modes = indexRowsStores.get(view);
  if (!modes) {
    modes = new Map();
    indexRowsStores.set(view, modes);
  }
  const existing = modes.get(includeSummary);
  if (existing) return existing;
  let rows: readonly TurnIndexRow[] = EMPTY_ROWS;
  let observedVersion = -1;
  const positions = new Map<string, number>();
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  const rebuild = () => {
    const next: TurnIndexRow[] = [];
    for (let i = loadedStart(view); i < view.turnCount; i += 1) {
      const row = view.index(i);
      if (!row || isUnloadedTurnId(row.id)) continue;
      const position = positions.get(row.id);
      const previous = position === undefined ? undefined : rows[position];
      next.push(
        previous && indexRowEqual(previous, row, includeSummary)
          ? previous
          : projectIndexRow(row, includeSummary)
      );
    }
    if (next.length !== rows.length || next.some((row, i) => row !== rows[i])) rows = next;
    positions.clear();
    rows.forEach((row, i) => positions.set(row.id, i));
    observedVersion = view.version;
  };
  const read = () => {
    // Released stores receive no events; refresh once on re-acquisition.
    if (observedVersion !== view.version) rebuild();
    return rows;
  };
  const store: IndexRowsStore = {
    read,
    subscribe(listener) {
      read();
      listeners.add(listener);
      if (!unsubscribe) {
        unsubscribe = view.subscribe((change) => {
          const previous = rows;
          if (change.kind === 'structure' || (change.ids.length === 0 && !change.indexIds)) {
            rebuild();
          } else {
            let next: TurnIndexRow[] | undefined;
            for (const id of new Set([...change.ids, ...(change.indexIds ?? [])])) {
              const position = positions.get(id);
              const row = view.index(view.indexOf(id));
              const old = position === undefined ? undefined : rows[position];
              if (!row || !old || position === undefined) {
                rebuild();
                next = undefined;
                break;
              }
              if (indexRowEqual(old, row, includeSummary)) continue;
              next ??= [...rows];
              next[position] = projectIndexRow(row, includeSummary);
            }
            if (next) rows = next;
            observedVersion = view.version;
          }
          if (previous !== rows) for (const notify of listeners) notify();
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribe?.();
          unsubscribe = undefined;
        }
      };
    },
  };
  modes.set(includeSummary, store);
  return store;
}

/**
 * Index rows refreshed by reported identities. Omit summaries to ignore prose
 * deltas. A loaded-only consumer shares the same rows without requesting older pages.
 */
export function useConversationIndexRows(
  view: ConversationView | null | undefined,
  options: { includeSummary?: boolean; enabled?: boolean; directory?: 'complete' | 'loaded' } = {}
): readonly TurnIndexRow[] {
  const includeSummary = options.includeSummary !== false;
  const complete = options.directory !== 'loaded';
  const enabled = options.enabled !== false;
  const store = useMemo(
    () => (view ? indexRowsStore(view, includeSummary) : undefined),
    [view, includeSummary]
  );
  const retained = useRef<{ store: IndexRowsStore; rows: readonly TurnIndexRow[] } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) =>
      store && enabled ? subscribeOnFrame(store.subscribe, listener) : () => {},
    [store, enabled]
  );
  const read = useCallback(() => {
    if (retained.current?.store !== store) retained.current = null;
    if (!store) return EMPTY_ROWS;
    if (!enabled) return retained.current?.store === store ? retained.current.rows : EMPTY_ROWS;
    const rows = store.read();
    retained.current = { store, rows };
    return rows;
  }, [store, enabled]);
  useEffect(() => {
    if (!enabled || !complete) return;
    const directory = view?.acquireDirectory?.();
    return () => directory?.release();
  }, [view, enabled, complete]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * The hydrated tail as a contiguous array, identity-stable while its turns are
 * unchanged. This is what the "latest turn" readers that used to scan the whole
 * history read instead. `availableTurns` includes hydrated bodies beyond gaps
 * in the same leased window, for independent pending permission/question prompts.
 */
export function useConversationTail(
  view: ConversationView | null | undefined,
  options: { extendToLastUserTurn?: boolean } = {}
): { turns: readonly SessionHistory[]; availableTurns: readonly SessionHistory[]; from: number } {
  const version = useConversationVersion(view);
  const extend = options.extendToLastUserTurn === true;
  const from = view ? resolveTailStart(view, { extendToLastUserTurn: extend }) : 0;
  const to = view?.turnCount ?? 0;
  useTurnRange(view, from, to);
  const previousRef = useRef<{
    from: number;
    turns: readonly SessionHistory[];
    availableTurns: readonly SessionHistory[];
  }>({
    from: 0,
    turns: EMPTY_TURNS,
    availableTurns: EMPTY_TURNS,
  });
  return useMemo(() => {
    if (!view) return { turns: EMPTY_TURNS, availableTurns: EMPTY_TURNS, from: 0 };
    const next = collectHydratedRange(view, from, to);
    const previous = previousRef.current;
    const same =
      previous.from === from &&
      previous.turns.length === next.length &&
      previous.turns.every((turn, i) => turn === next[i]);
    const turns = same ? previous.turns : next;
    const available = collectHydratedRange(view, from, to, { skipGaps: true });
    const sameAvailable =
      previous.from === from &&
      previous.availableTurns.length === available.length &&
      previous.availableTurns.every((turn, i) => turn === available[i]);
    const availableTurns = sameAvailable ? previous.availableTurns : available;
    previousRef.current = { from, turns, availableTurns };
    return { turns, availableTurns, from };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, from, to, version]);
}

/**
 * A per-turn fact table over the whole conversation (see
 * `createConversationDerivation`). `derive` must be referentially stable
 * (module level): a new function restarts the background pass.
 */
export function useConversationDerivation<F>(
  view: ConversationView | null | undefined,
  derive: DeriveTurnFact<F>,
  enabled = true
): { facts: ReadonlyMap<string, F>; complete: boolean; version: number } {
  const [retained, setRetained] = useState<{
    view: ConversationView;
    table: ConversationDerivation<F>;
  } | null>(null);
  const derivation = retained && retained.view === view ? retained.table : null;
  useEffect(() => {
    if (!view || !enabled) {
      setRetained((previous) => (previous?.view === view ? previous : null));
      return;
    }
    const lease = acquireConversationDerivation(view, derive);
    const next = lease.table;
    setRetained((previous) =>
      previous?.view === view && previous.table === next ? previous : { view, table: next }
    );
    return () => {
      lease.release();
    };
  }, [view, derive, enabled]);
  const subscribe = useCallback(
    (onChange: () => void) =>
      derivation && enabled
        ? subscribeOnFrame((listener) => derivation.subscribe(listener), onChange)
        : () => {},
    [derivation, enabled]
  );
  const read = useCallback(() => derivation?.version ?? -1, [derivation]);
  const version = useSyncExternalStore(subscribe, read, read);
  return useMemo(
    () => ({
      facts: derivation?.facts ?? EMPTY_FACTS,
      complete: derivation?.complete ?? false,
      version,
    }),
    [derivation, version]
  );
}

const EMPTY_FACTS: ReadonlyMap<string, never> = new Map<string, never>();
