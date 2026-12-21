import { useCallback, useSyncExternalStore } from 'react';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';

export type PreviewFocusSource = 'managed-iframe' | 'native-web-contents';

export type PreviewFocusLease = {
  readonly source: PreviewFocusSource;
  readonly onExit: () => void;
};

const leases = new Map<string, PreviewFocusLease>();
const listeners = new Set<() => void>();

let lastMainSynced = false;
let stopExitListener: (() => void) | null = null;

function hasManagedIframeLease(): boolean {
  for (const lease of leases.values()) {
    if (lease.source === 'managed-iframe') return true;
  }
  return false;
}

function syncMainPassthrough(): void {
  const nextMainSynced = hasManagedIframeLease();
  if (nextMainSynced === lastMainSynced) return;
  lastMainSynced = nextMainSynced;
  void getIpcServices()
    ?.app.setPreviewShortcutPassthrough(nextMainSynced)
    .catch(() => {
      // Ignore teardown races while an Electron window is closing.
    });
}

function notify(): void {
  for (const listener of listeners) listener();
}

function ensureElectronExitListener(): void {
  if (stopExitListener || typeof window === 'undefined' || !window.ipc) return;
  stopExitListener = onIpcEvent('app.previewFocusExit', () => {
    exitPreviewFocus();
  });
}

export function isPreviewFocusCaptured(id?: string): boolean {
  return id === undefined ? leases.size > 0 : leases.has(id);
}

export function subscribePreviewFocusCapture(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePreviewFocusCaptured(id?: string): boolean {
  const getSnapshot = useCallback(() => (id ? leases.has(id) : leases.size > 0), [id]);
  return useSyncExternalStore(subscribePreviewFocusCapture, getSnapshot, () => false);
}

export function enterPreviewFocus(id: string, lease: PreviewFocusLease): void {
  ensureElectronExitListener();
  const prev = leases.get(id);
  if (prev && prev.source === lease.source && prev.onExit === lease.onExit) return;
  leases.set(id, lease);
  syncMainPassthrough();
  notify();
}

/** Releases a focus lease without moving DOM focus (used for outside clicks, blur, unmount). */
export function leavePreviewFocus(id: string): void {
  if (!leases.delete(id)) return;
  syncMainPassthrough();
  notify();
}

/** Releases one lease (or all leases) and invokes `onExit` to restore focus to Lody. */
export function exitPreviewFocus(id?: string): void {
  const targets: PreviewFocusLease[] = [];
  if (id !== undefined) {
    const lease = leases.get(id);
    if (!lease) return;
    leases.delete(id);
    targets.push(lease);
  } else {
    if (leases.size === 0) return;
    targets.push(...leases.values());
    leases.clear();
  }
  syncMainPassthrough();
  notify();
  for (const lease of targets) {
    try {
      lease.onExit();
    } catch (error) {
      console.error('[preview-focus] exit handler failed', error);
    }
  }
}

export function resetPreviewFocusCaptureForTest(): void {
  const hadLeases = leases.size > 0;
  leases.clear();
  lastMainSynced = false;
  if (stopExitListener) {
    stopExitListener();
    stopExitListener = null;
  }
  if (hadLeases) notify();
}
