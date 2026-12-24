import { useMemo } from 'react';
import type {
  CheckForElectronUpdateResult,
  ElectronUpdaterState,
  QuitAndInstallElectronUpdateResult,
} from '@lody/shared';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import {
  useExternalSnapshot,
  type SnapshotLease,
  type SnapshotSource,
} from '@/lib/external-snapshot';

type UpdaterSnapshot = {
  state: ElectronUpdaterState | null;
  isInstalling: boolean;
};

export type ElectronUpdaterController = UpdaterSnapshot & {
  checkForUpdates: () => Promise<CheckForElectronUpdateResult>;
  quitAndInstall: () => Promise<QuitAndInstallElectronUpdateResult>;
};

const EMPTY_SNAPSHOT: UpdaterSnapshot = {
  state: null,
  isInstalling: false,
};

let snapshot: UpdaterSnapshot = EMPTY_SNAPSHOT;
let refCount = 0;
let generation = 0;
let receivedPush = false;
let unsubscribeIpc: (() => void) | null = null;
let inFlightInstall: Promise<QuitAndInstallElectronUpdateResult> | null = null;
const listeners = new Set<() => void>();

function publish(next: UpdaterSnapshot): void {
  if (
    Object.is(snapshot.state, next.state) &&
    Object.is(snapshot.isInstalling, next.isInstalling)
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function shouldResetInstallingOnPush(
  prev: ElectronUpdaterState | null,
  next: ElectronUpdaterState
): boolean {
  // Sparkle and relaunch prompts can return `{ ok: true }` before failing or
  // being superseded asynchronously; clear the pending flag once a push leaves
  // `downloaded`, switches target version, or reports a new error.
  return (
    next.phase !== 'downloaded' ||
    next.downloadedVersion !== prev?.downloadedVersion ||
    (Boolean(next.error) && next.error !== prev?.error)
  );
}

function start(): void {
  if (!isElectronRenderer()) return;
  const services = getIpcServices();
  if (!services) return;

  const roomGeneration = generation;
  unsubscribeIpc = onIpcEvent('updater.state', (next) => {
    if (roomGeneration !== generation) return;
    receivedPush = true;
    const isInstalling =
      inFlightInstall === null &&
      snapshot.isInstalling &&
      shouldResetInstallingOnPush(snapshot.state, next)
        ? false
        : snapshot.isInstalling;
    publish({ state: next, isInstalling });
  });

  void services.updater
    .getState()
    .then((initial) => {
      // The initial read only seeds state until a live push arrives, and never
      // crosses a 1 -> 0 -> 1 room teardown boundary.
      if (roomGeneration === generation && !receivedPush) {
        publish({ state: initial, isInstalling: snapshot.isInstalling });
      }
    })
    .catch(() => undefined);
}

function stop(): void {
  generation += 1;
  unsubscribeIpc?.();
  unsubscribeIpc = null;
  receivedPush = false;
  inFlightInstall = null;
  snapshot = EMPTY_SNAPSHOT;
}

const updaterSource: SnapshotSource<UpdaterSnapshot> = {
  getSnapshot: () => snapshot,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

function acquire(): SnapshotLease {
  refCount += 1;
  if (refCount === 1) {
    start();
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      refCount -= 1;
      if (refCount === 0) {
        stop();
      }
    },
  };
}

async function checkForUpdates(): Promise<CheckForElectronUpdateResult> {
  if (!isElectronRenderer()) return { started: false, error: 'updater_unavailable' };
  const services = getIpcServices();
  if (!services) return { started: false, error: 'updater_unavailable' };
  try {
    return await services.updater.checkForUpdates();
  } catch (error) {
    return {
      started: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function quitAndInstall(): Promise<QuitAndInstallElectronUpdateResult> {
  if (inFlightInstall !== null) return inFlightInstall;
  if (snapshot.isInstalling) return Promise.resolve({ ok: true });
  if (!isElectronRenderer()) {
    return Promise.resolve({ ok: false, error: 'updater_unavailable' });
  }
  const services = getIpcServices();
  if (!services) {
    return Promise.resolve({ ok: false, error: 'updater_unavailable' });
  }

  const roomGeneration = generation;
  publish({ state: snapshot.state, isInstalling: true });

  const request = (async (): Promise<QuitAndInstallElectronUpdateResult> => {
    try {
      const result = await services.updater.quitAndInstall();
      if (roomGeneration === generation && !result.ok) {
        publish({ state: snapshot.state, isInstalling: false });
      }
      return result;
    } catch (error) {
      if (roomGeneration === generation) {
        publish({ state: snapshot.state, isInstalling: false });
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (roomGeneration === generation) {
        inFlightInstall = null;
      }
    }
  })();

  inFlightInstall = request;
  return request;
}

/**
 * Projects the shared Electron updater room: one ref-counted IPC subscription,
 * shared `isInstalling` state, and single-flight `quitAndInstall` across the
 * sidebar banner, sidebar footer button, and About settings surfaces.
 */
export function useElectronUpdater(): ElectronUpdaterController {
  const current = useExternalSnapshot(updaterSource, acquire);
  return useMemo(
    () => ({
      state: current.state,
      isInstalling: current.isInstalling,
      checkForUpdates,
      quitAndInstall,
    }),
    [current.isInstalling, current.state]
  );
}

export function useElectronUpdaterState(): ElectronUpdaterState | null {
  return useElectronUpdater().state;
}
