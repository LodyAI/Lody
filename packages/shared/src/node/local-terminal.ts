import {
  getLocalDaemonRunFilePath,
  getLocalDaemonSocketPath,
  readLocalDaemonRunFile,
} from './local-ipc';
import { getInstallationProfile } from './installation-profile';
import type { PlatformKind } from '../platform-kind';

// Keep this file in sync with local-terminal.cjs. Electron main consumes the
// CommonJS export while the CLI daemon consumes this TypeScript module.
export function getLocalTerminalSocketPath(platform?: PlatformKind): string {
  // Same 0700 run dir as the control/probe sockets — never a world-writable
  // shared tmpdir, so other local users cannot squat or symlink the
  // well-known path (S1).
  return getLocalDaemonSocketPath(
    `${getInstallationProfile(platform).namespace}-terminal`,
    platform
  );
}

/**
 * Discovers the active terminal socket path from `daemon.json` when published
 * (required for deep `LODY_DATA_DIR` / S1 private short-dir fallback), and
 * falls back to `getLocalTerminalSocketPath` for older Node daemon run files
 * that omit `terminalSocketPath`.
 */
export function resolveLocalTerminalSocketPath(
  platform?: PlatformKind,
  runFilePath: string = getLocalDaemonRunFilePath(platform)
): string {
  try {
    const runFile = readLocalDaemonRunFile(runFilePath);
    const published = runFile.terminalSocketPath?.trim();
    if (published) {
      return published;
    }
  } catch {
    // Missing/unreadable run file or older Node run file without terminalSocketPath.
  }
  return getLocalTerminalSocketPath(platform);
}
