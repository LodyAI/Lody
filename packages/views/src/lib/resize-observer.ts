const RESIZE_OBSERVER_LOOP_MESSAGES = new Set([
  'ResizeObserver loop completed with undelivered notifications.',
  'ResizeObserver loop limit exceeded',
]);

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message : null;
  }
  return null;
}

export function isResizeObserverLoopError(error: unknown): boolean {
  const message = readErrorMessage(error);
  return message !== null && RESIZE_OBSERVER_LOOP_MESSAGES.has(message);
}

function scheduleFrame(
  ownerWindow: Window | typeof globalThis,
  callback: FrameRequestCallback
): () => void {
  if (
    typeof ownerWindow.requestAnimationFrame === 'function' &&
    typeof ownerWindow.cancelAnimationFrame === 'function'
  ) {
    const frameId = ownerWindow.requestAnimationFrame(callback);
    return () => ownerWindow.cancelAnimationFrame(frameId);
  }

  const timeoutId = ownerWindow.setTimeout(() => callback(Date.now()), 0);
  return () => ownerWindow.clearTimeout(timeoutId);
}

export function observeResizeOnAnimationFrame(
  target: Element,
  callback: ResizeObserverCallback
): () => void {
  const ownerWindow = target.ownerDocument?.defaultView ?? globalThis;
  const ResizeObserverCtor =
    typeof ownerWindow.ResizeObserver === 'function'
      ? ownerWindow.ResizeObserver
      : typeof ResizeObserver === 'function'
        ? ResizeObserver
        : undefined;
  if (!ResizeObserverCtor) return () => {};

  let cancelFrame: (() => void) | null = null;
  let pendingEntries: ResizeObserverEntry[] | null = null;
  let pendingObserver: ResizeObserver | null = null;
  let disconnected = false;

  const observer = new ResizeObserverCtor((entries, currentObserver) => {
    pendingEntries = entries.slice();
    pendingObserver = currentObserver;
    if (cancelFrame) return;

    cancelFrame = scheduleFrame(ownerWindow, () => {
      cancelFrame = null;
      const nextEntries = pendingEntries;
      const nextObserver = pendingObserver;
      pendingEntries = null;
      pendingObserver = null;
      if (!disconnected && nextEntries && nextObserver) {
        callback(nextEntries, nextObserver);
      }
    });
  });

  observer.observe(target);

  return () => {
    disconnected = true;
    cancelFrame?.();
    cancelFrame = null;
    pendingEntries = null;
    pendingObserver = null;
    observer.disconnect();
  };
}

const installedLoopErrorWindows = new WeakSet<Window>();

export function installResizeObserverLoopErrorHandler(
  targetWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined
): () => void {
  if (!targetWindow || installedLoopErrorWindows.has(targetWindow)) return () => {};
  installedLoopErrorWindows.add(targetWindow);

  const onError = (event: ErrorEvent) => {
    if (!isResizeObserverLoopError(event.error ?? event.message)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  targetWindow.addEventListener('error', onError, true);
  return () => {
    targetWindow.removeEventListener('error', onError, true);
    installedLoopErrorWindows.delete(targetWindow);
  };
}
