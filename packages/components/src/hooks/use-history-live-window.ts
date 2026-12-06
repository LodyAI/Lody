import { useEffect, useState } from 'react';
import type { HistoryLiveSync, HistoryLiveWindow } from '@/components/ai-gui/assistant-turn-timing';

const MAX_RETAINED_LIVE_WINDOWS = 200;
const retainedLiveWindows = new Map<string, HistoryLiveWindow>();

const rememberLiveWindow = (sessionId: string, window: HistoryLiveWindow): void => {
  retainedLiveWindows.delete(sessionId);
  retainedLiveWindows.set(sessionId, window);
  while (retainedLiveWindows.size > MAX_RETAINED_LIVE_WINDOWS) {
    const oldest = retainedLiveWindows.keys().next().value;
    if (oldest === undefined) break;
    retainedLiveWindows.delete(oldest);
  }
};

const resolveInitialSince = (
  sync: HistoryLiveSync,
  sessionId: string | undefined
): number | null => {
  if (sync !== 'live') return null;
  if (sessionId) {
    const retained = retainedLiveWindows.get(sessionId);
    if (retained?.sync === 'live' && retained.since !== null) {
      return retained.since;
    }
  }
  return Date.now();
};

/**
 * Opens a new live window each time `sync` transitions to `live` (opening or
 * reconnecting) and closes it otherwise, so a catch-up import that follows
 * re-entering live sync is never read as fresh output. When `sessionId` is
 * supplied, remounting while the session stayed `live` preserves its existing
 * window instead of resetting `since`.
 */
export function useHistoryLiveWindow(
  sync: HistoryLiveSync,
  sessionId?: string
): HistoryLiveWindow {
  const [state, setState] = useState<{
    sessionId: string | undefined;
    sync: HistoryLiveSync;
    since: number | null;
  }>(() => {
    const since = resolveInitialSince(sync, sessionId);
    if (sessionId) rememberLiveWindow(sessionId, { sync, since });
    return { sessionId, sync, since };
  });

  useEffect(() => {
    setState((prev) => {
      if (prev.sessionId === sessionId && prev.sync === sync) {
        if (sessionId) rememberLiveWindow(sessionId, { sync, since: prev.since });
        return prev;
      }
      const nextSince =
        sync === 'live'
          ? prev.sessionId !== sessionId
            ? resolveInitialSince(sync, sessionId)
            : Date.now()
          : null;
      if (sessionId) rememberLiveWindow(sessionId, { sync, since: nextSince });
      return { sessionId, sync, since: nextSince };
    });
  }, [sessionId, sync]);

  const effectiveSince =
    sync !== 'live'
      ? null
      : state.sessionId === sessionId && state.sync === 'live'
        ? state.since
        : resolveInitialSince(sync, sessionId);

  return { sync, since: effectiveSince };
}

/** @internal Test helper to isolate retained per-session live windows. */
export const clearRetainedHistoryLiveWindows = (): void => {
  retainedLiveWindows.clear();
};
