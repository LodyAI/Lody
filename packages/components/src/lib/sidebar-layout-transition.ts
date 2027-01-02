/**
 * Coordinates the desktop sidebar's 220 ms CSS transform slide without
 * triggering React re-renders across the workspace. Expensive resize/compositor
 * consumers (the conversation scroll engine, composer footer measurement, and
 * sidebar WorkingGrid animations) pause per-frame work while the sidebar slides
 * and settle once on `transitionend` / `transitioncancel`.
 */

type Listener = (transitioning: boolean) => void;

const listeners = new Set<Listener>();
let activeTransitions = 0;

function notify(next: boolean): void {
  for (const listener of listeners) {
    listener(next);
  }
}

export function isSidebarLayoutTransitioning(): boolean {
  return activeTransitions > 0;
}

export function subscribeSidebarLayoutTransition(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Marks a sidebar layout transition in progress until the returned `end()`
 * handle is called (typically on `transitionend` or cleanup) or `fallbackMs`
 * elapses. Overlapping toggles stay active until the last transition finishes.
 */
export function beginSidebarLayoutTransition(fallbackMs: number): () => void {
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const end = () => {
    if (ended) return;
    ended = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeTransitions > 0) {
      activeTransitions -= 1;
      if (activeTransitions === 0) {
        notify(false);
      }
    }
  };

  const wasActive = activeTransitions > 0;
  activeTransitions += 1;
  if (!wasActive) {
    notify(true);
  }
  if (fallbackMs > 0) {
    timer = setTimeout(end, fallbackMs);
  }

  return end;
}

/** Test-only reset to prevent leaked state if a test interrupts a transition. */
export function resetSidebarLayoutTransitionForTests(): void {
  const wasActive = activeTransitions > 0;
  activeTransitions = 0;
  if (wasActive) {
    notify(false);
  }
}
