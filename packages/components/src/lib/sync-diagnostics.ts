import type { PlatformKind } from '@lody/platform';
import {
  isSyncDiagnosticsCompileTimeSelfhost,
  isSyncDiagnosticsRemoteDisabled,
  type SyncDiagnosticsDeploymentMode,
} from '@lody/shared/sync-diagnostics';

const SYNC_DIAGNOSTICS_OPT_IN_KEY = 'lody:sync-diagnostics-opt-in';
const SYNC_DIAGNOSTICS_EXPORTER_EVENT = 'lody:sync-diagnostics-exporter';

let selfhostOverride: boolean | null = null;
let registeredLocalExporter: (() => Promise<void> | void) | null = null;

function notifyOptInChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SYNC_DIAGNOSTICS_OPT_IN_KEY));
  }
}

function notifyExporterChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SYNC_DIAGNOSTICS_EXPORTER_EVENT));
  }
}

function readViteDeploymentEnv(): Record<string, string | undefined> | undefined {
  const meta = import.meta as { env?: Record<string, string | undefined> } | undefined;
  return meta?.env;
}

export function setSelfhostSyncDiagnosticsDisabledForTest(disabled: boolean | null): void {
  if (selfhostOverride === disabled) return;
  selfhostOverride = disabled;
  notifyOptInChange();
}

export interface ClientSyncDiagnosticsGateOptions {
  readonly platformKind?: PlatformKind;
  readonly hasTelemetryCapability?: boolean;
  readonly deploymentMode?: SyncDiagnosticsDeploymentMode;
}

/**
 * Compile-time and runtime hard gate for remote on-demand sync log pulls.
 * Returns `true` (disabled) in `local` (OSS) builds, `lody-selfhost` builds,
 * or whenever telemetry capability is absent.
 */
export function isSyncDiagnosticsRemoteDisabledClient(
  options: ClientSyncDiagnosticsGateOptions = {}
): boolean {
  if (selfhostOverride === true || isSyncDiagnosticsCompileTimeSelfhost()) {
    return true;
  }
  if (options.platformKind === 'local' || options.hasTelemetryCapability === false) {
    return true;
  }
  return isSyncDiagnosticsRemoteDisabled({
    platform: options.platformKind ?? 'cloud',
    deploymentMode: options.deploymentMode,
    env: readViteDeploymentEnv(),
    selfhostBuild: false,
  });
}

/**
 * Reads the standalone device opt-in preference for on-demand sync diagnostics.
 * Defaults strictly to `false` (opt-in), never reads PostHog `lody:usage-sharing`,
 * and always returns `false` when remote sync diagnostics are hard-disabled.
 */
export function readDeviceSyncDiagnosticsOptIn(
  options: ClientSyncDiagnosticsGateOptions = {}
): boolean {
  if (typeof window === 'undefined' || isSyncDiagnosticsRemoteDisabledClient(options)) {
    return false;
  }
  try {
    const choice = window.localStorage.getItem(SYNC_DIAGNOSTICS_OPT_IN_KEY);
    return choice !== null && /^on:\d+$/.test(choice);
  } catch {
    return false;
  }
}

/**
 * Persists the standalone device opt-in preference (`lody:sync-diagnostics-opt-in`).
 * Refuses enabling when remote sync diagnostics are disabled in `local` or `lody-selfhost`.
 */
export function writeDeviceSyncDiagnosticsOptIn(
  enabled: boolean,
  options: ClientSyncDiagnosticsGateOptions = {}
): boolean {
  if (enabled && isSyncDiagnosticsRemoteDisabledClient(options)) {
    notifyOptInChange();
    return false;
  }
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    window.localStorage.setItem(SYNC_DIAGNOSTICS_OPT_IN_KEY, enabled ? `on:${Date.now()}` : 'off');
    return enabled;
  } catch {
    return false;
  } finally {
    notifyOptInChange();
  }
}

export function subscribeSyncDiagnosticsOptIn(listener: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SYNC_DIAGNOSTICS_OPT_IN_KEY) {
      listener();
    }
  };
  window.addEventListener(SYNC_DIAGNOSTICS_OPT_IN_KEY, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(SYNC_DIAGNOSTICS_OPT_IN_KEY, listener);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Registers a local `.jsonl.zst` sync-log export handler for desktop/CLI shells
 * without requiring cross-package Electron IPC changes in this PR.
 */
export function registerSyncDiagnosticsLocalExporter(
  exporter: (() => Promise<void> | void) | null
): () => void {
  registeredLocalExporter = exporter;
  notifyExporterChange();
  return () => {
    if (registeredLocalExporter === exporter) {
      registeredLocalExporter = null;
      notifyExporterChange();
    }
  };
}

export function getSyncDiagnosticsLocalExporter(): (() => Promise<void> | void) | null {
  return registeredLocalExporter;
}

export function subscribeSyncDiagnosticsLocalExporter(listener: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  window.addEventListener(SYNC_DIAGNOSTICS_EXPORTER_EVENT, listener);
  return () => {
    window.removeEventListener(SYNC_DIAGNOSTICS_EXPORTER_EVENT, listener);
  };
}
