import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConversationRange, ConversationView } from '@/lib/conversation-view';

/** Bounds live views: each one is a frame with its own document of several megabytes. */
export const MAX_RETAINED_MCP_APP_ROWS = 3;

type RetainedRow = { rowKey: string; turnId: string };

/** Reports the row a running view was last seen in; a no-op outside a conversation list. */
export const McpAppRetentionContext = createContext<(row: RetainedRow) => void>(() => {});

const NO_ROWS: readonly RetainedRow[] = [];

/**
 * Unmounting a row destroys its view's browsing context and everything the
 * reader did in it. The rows last seen with a running view stay mounted as long
 * as this conversation, each with a lease: an evicted turn becomes a placeholder
 * row, which would unmount the view too. Retained views keep running off screen.
 */
export function useMcpAppRetention(
  view: ConversationView | null | undefined,
  rows: ReadonlyArray<{ key: string }>,
  leadingRowCount: number
): { report: (row: RetainedRow) => void; turnIds: ReadonlySet<string>; keepMounted: number[] } {
  const [state, setState] = useState<{
    view: typeof view;
    rows: readonly RetainedRow[];
  }>({ view, rows: NO_ROWS });
  const retained = state.view === view ? state.rows : NO_ROWS;
  const report = useCallback(
    (row: RetainedRow) =>
      setState((current) => {
        const previous = current.view === view ? current.rows : NO_ROWS;
        if (previous[0]?.rowKey === row.rowKey) return current;
        const others = previous.filter(({ rowKey }) => rowKey !== row.rowKey);
        return { view, rows: [row, ...others].slice(0, MAX_RETAINED_MCP_APP_ROWS) };
      }),
    [view]
  );
  const turnKey = [...new Set(retained.map(({ turnId }) => turnId))].sort().join('\0');
  const turnIds = useMemo(() => new Set(turnKey === '' ? [] : turnKey.split('\0')), [turnKey]);

  const leases = useRef(new Map<string, ConversationRange>());
  useLayoutEffect(() => {
    for (const id of turnIds) {
      const index = leases.current.has(id) ? -1 : (view?.indexOf(id) ?? -1);
      if (!view || index < 0) continue;
      const lease = view.acquireRange(index, index + 1);
      leases.current.set(id, lease);
      lease.ready.catch(() => {
        if (leases.current.get(id) !== lease) return;
        leases.current.delete(id);
        lease.release();
      });
    }
    for (const [id, lease] of leases.current) {
      if (turnIds.has(id)) continue;
      leases.current.delete(id);
      lease.release();
    }
  }, [view, turnIds]);
  useLayoutEffect(() => {
    const held = leases.current;
    return () => {
      for (const lease of held.values()) lease.release();
      held.clear();
    };
  }, [view]);

  const keys = new Set(retained.map(({ rowKey }) => rowKey));
  const keepMounted =
    keys.size === 0
      ? []
      : rows.flatMap((row, index) => (keys.has(row.key) ? [index + leadingRowCount] : []));
  return { report, turnIds, keepMounted };
}
