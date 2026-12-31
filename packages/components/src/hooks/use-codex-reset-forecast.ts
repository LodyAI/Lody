import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { getServerTimeOffset } from '@lody/shared';

import { useStableNow } from '@/hooks/use-stable-now';
import {
  getCodexResetForecastStore,
  resolveCodexResetForecast,
  type CodexResetForecastState,
  type CodexResetForecastView,
} from '@/lib/codex-reset-forecast';

const IDLE_STATE: CodexResetForecastState = { status: 'idle' };
const noopSubscribe = () => () => {};
const getIdleSnapshot = () => IDLE_STATE;

export type UseCodexResetForecastResult = {
  state: CodexResetForecastState;
  view: CodexResetForecastView;
  /** Server-synced timestamp updated on the shared 60s tick while active. */
  nowMs: number;
  /** Force a refresh (e.g. from the dialog's retry button). */
  refresh: () => void;
};

/**
 * Connects a surface to the shared Codex reset forecast store.
 *
 * - `enabled === false`: zero store subscriptions, zero timer subscriptions, no requests, idle state.
 * - `enabled === true, active === false` (e.g. a closed dialog finishing its exit transition):
 *   unsubscribed from both the store and the 60s clock, triggers no requests, yet keeps reading
 *   the last cached snapshot so closing animations never flash a loading state.
 * - `enabled && active`: subscribed to store + 60s clock and revalidates once on reveal.
 */
export function useCodexResetForecast(
  enabled: boolean,
  active = enabled
): UseCodexResetForecastResult {
  const isLive = enabled && active;
  const store = getCodexResetForecastStore();
  const state = useSyncExternalStore(
    isLive ? store.subscribe : noopSubscribe,
    enabled ? store.getState : getIdleSnapshot,
    getIdleSnapshot
  );
  const clock = useStableNow(60_000, isLive);
  const nowMs = clock.getTime() + getServerTimeOffset();

  useEffect(() => {
    if (!isLive) return;
    void store.revalidate();
  }, [isLive, store]);

  const refresh = useCallback(() => {
    if (!isLive) return;
    void store.refresh();
  }, [isLive, store]);

  const view = useMemo(() => resolveCodexResetForecast(state, nowMs), [state, nowMs]);

  return { state, view, nowMs, refresh };
}
