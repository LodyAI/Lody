import { useEffect, useRef } from 'react';

/** Runs `tick` every `ms` while `active`, never overlapping; the latest `tick` is used.
 * An optional `subscribe` hint runs it at once on a change; the poll stays the fallback,
 * and the hint is released whenever the poll stops. */
export function usePoll(
  active: boolean,
  ms: number,
  tick: () => Promise<void>,
  subscribe?: (changed: () => void) => () => void,
  immediate = false
) {
  const latest = useRef(tick);
  latest.current = tick;
  useEffect(() => {
    if (!active) return undefined;
    let running = false;
    let again = false;
    let stopped = false;
    const run = () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      void latest.current().finally(() => {
        running = false;
        if (again && !stopped) {
          again = false;
          run();
        }
      });
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribe?.(run);
    } catch {
      /* Live hints are optional; the poll still reads the same verified state. */
    }
    const timer = setInterval(
      () => {
        if (!running) run();
      },
      unsubscribe === undefined ? ms : Math.max(ms, 8_000)
    );
    const onOnline = () => {
      if (!running) run();
    };
    window.addEventListener('online', onOnline);
    if (immediate) run();
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
      unsubscribe?.();
    };
  }, [active, ms, subscribe, immediate]);
}
