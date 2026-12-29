import * as React from 'react';
import type { MentionFileSearchEntry, PathSuggestion } from './engine';
import { createFileSearchClient } from './client';

const EMPTY_ITEMS: PathSuggestion[] = [];

/**
 * Search the file index off-thread. Never falls back to the UI thread.
 *
 * Keeps the previous results for the same `entry` visible while a refined query
 * runs so typing does not flash the menu empty, while still discarding results
 * immediately whenever `entry` changes or the search closes. When `keepAlive`
 * is true (the `@` menu stays open), an already-started Worker stays warm across
 * transient `term === null` gaps (e.g. backspacing to bare `@`) and terminates
 * when the menu closes, the `entry` changes, or the worker fails.
 */
export function useMentionFileSearch(
  entry: MentionFileSearchEntry | null,
  term: string | null,
  options?: { keepAlive?: boolean }
) {
  const keepAlive = options?.keepAlive ?? false;
  const queryActive = entry !== null && term !== null;
  const client = React.useRef<ReturnType<typeof createFileSearchClient> | null>(null);
  const [result, setResult] = React.useState<{
    entry: MentionFileSearchEntry;
    term: string;
    items: PathSuggestion[];
  } | null>(null);
  const [failure, setFailure] = React.useState<MentionFileSearchEntry | null>(null);
  // Arm worker retention only after a real file query ran during this open cycle
  // so opening bare `@` never spawns or indexes a Worker eagerly.
  const [armedEntry, setArmedEntry] = React.useState<MentionFileSearchEntry | null>(null);
  if (queryActive && armedEntry !== entry) {
    setArmedEntry(entry);
  } else if (
    (!keepAlive && !queryActive && armedEntry !== null) ||
    (entry === null && armedEntry !== null)
  ) {
    setArmedEntry(null);
  }
  const workerEnabled =
    entry !== null && (queryActive || (keepAlive && armedEntry === entry && failure !== entry));

  React.useEffect(() => {
    if (!workerEnabled || !entry) return undefined;
    let alive = true;
    setResult(null);
    setFailure(null);
    try {
      const worker = new Worker(new URL('./search.worker.ts', import.meta.url), {
        type: 'module',
      });
      client.current = createFileSearchClient(
        worker,
        entry,
        (query, items) => {
          if (alive) setResult({ entry, term: query, items });
        },
        () => {
          if (alive) {
            setFailure(entry);
            setArmedEntry(null);
          }
        }
      );
    } catch {
      setFailure(entry);
      setArmedEntry(null);
    }
    return () => {
      alive = false;
      client.current?.dispose();
      client.current = null;
    };
  }, [entry, workerEnabled]);

  React.useEffect(() => {
    if (!queryActive) {
      // Cancel any in-flight worker query and clear cached results when leaving
      // file search so a late reply never repopulates results across bare `@`.
      client.current?.cancel();
      setResult((prev) => (prev === null ? prev : null));
      return;
    }
    client.current?.query(term);
  }, [entry, queryActive, term]);

  const sameEntry = queryActive && result?.entry === entry;
  const current = sameEntry && result.term === term;
  const error = queryActive && failure === entry;
  return {
    items: sameEntry && !error ? result.items : EMPTY_ITEMS,
    status: error
      ? ('error' as const)
      : queryActive && !current
        ? ('loading' as const)
        : ('ready' as const),
  };
}
