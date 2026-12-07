import { useEffect, useState } from 'react';
import type { HistoryLiveSync, HistoryLiveWindow } from '@/components/ai-gui/assistant-turn-timing';

const MAX_RETAINED_LIVE_WINDOWS = 200;
/** Only sessions currently in `live` sync have an entry; leaving `live` removes it. */
const retainedLiveSinceBySession = new Map<string, number>();

const rememberLiveSince = (sessionId: string, since: number): void => {
  retainedLiveSinceBySession.delete(sessionId);
  retainedLiveSinceBySession.set(sessionId, since);
  while (retainedLiveSinceBySession.size > MAX_RETAINED_LIVE_WINDOWS) {
    const oldest = retainedLiveSinceBySession.keys().next().value;
    if (oldest === undefined) break;
    retainedLiveSinceBySession.delete(oldest);
  }
};

const resolveInitialSince = (
  sync: HistoryLiveSync,
  sessionId: string | undefined
): number | null => {
  if (sync !== 'live') return null;
  if (sessionId) {
    const retained = retainedLiveSinceBySession.get(sessionId);
    if (retained !== undefined) return retained;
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
  }>(() => ({
    sessionId,
    sync,
    since: resolveInitialSince(sync, sessionId),
  }));

  if (state.sessionId !== sessionId || state.sync !== sync) {
    const nextSince =
      sync === 'live'
        ? state.sessionId !== sessionId
          ? resolveInitialSince(sync, sessionId)
          : Date.now()
        : null;
    setState({ sessionId, sync, since: nextSince });
  }

  useEffect(() => {
    if (!sessionId) return;
    if (state.sync === 'live' && state.since !== null) {
      rememberLiveSince(sessionId, state.since);
    } else {
      retainedLiveSinceBySession.delete(sessionId);
    }
  }, [sessionId, state.since, state.sync]);

  return { sync, since: sync === 'live' ? state.since : null };
}

/** @internal Test helper to isolate retained per-session live windows. */
export const clearRetainedHistoryLiveWindows = (): void => {
  retainedLiveSinceBySession.clear();
};
