import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';

const LINUX_DESKTOP_BROWSER_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_CURRENT_DESKTOP',
  'DESKTOP_SESSION',
  'KDE_FULL_SESSION',
  'GNOME_DESKTOP_SESSION_ID',
  'MATE_DESKTOP_SESSION_ID',
] as const;

const LINUX_XDG_OPEN_SHIM = '#!/bin/sh\nexit 1\n';

const DARWIN_OPEN_SHIM = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    http://*|https://*) exit 1 ;;
  esac
done
exec /usr/bin/open "$@"
`;

export type SuppressedBrowserLaunch = {
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
};

/**
 * Suppresses host OS browser launches in authentication child processes so
 * Lody's UI remains the sole owner of opening or pausing authorization pages.
 * Sets `BROWSER=none` (never `NO_BROWSER`, which hides Codex ChatGPT login),
 * strips Linux desktop display vars while keeping D-Bus keyring vars, and
 * prepends a temporary `0700` opener shim on Linux/macOS.
 */
export async function prepareSuppressedBrowserLaunch(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  logger?: Logger
): Promise<SuppressedBrowserLaunch> {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(nextEnv)) {
    if (key.toLowerCase() === 'browser') delete nextEnv[key];
  }
  nextEnv.BROWSER = 'none';

  if (platform === 'linux') {
    for (const key of LINUX_DESKTOP_BROWSER_ENV_KEYS) {
      delete nextEnv[key];
    }
  }

  if (platform !== 'linux' && platform !== 'darwin') {
    return { env: nextEnv, cleanup: async () => {} };
  }

  let shimDir: string | undefined;
  try {
    shimDir = await mkdtemp(path.join(os.tmpdir(), 'lody-auth-nobrowser-'));
    const [shimName, shimScript] =
      platform === 'linux' ? ['xdg-open', LINUX_XDG_OPEN_SHIM] : ['open', DARWIN_OPEN_SHIM];
    const shimPath = path.join(shimDir, shimName);
    await writeFile(shimPath, shimScript, { mode: 0o700 });
    await chmod(shimPath, 0o700);
    const existingPath = nextEnv.PATH ?? '';
    nextEnv.PATH = existingPath ? `${shimDir}${path.posix.delimiter}${existingPath}` : shimDir;
    const createdDir = shimDir;
    return {
      env: nextEnv,
      cleanup: async () => {
        await rm(createdDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    if (shimDir) await rm(shimDir, { recursive: true, force: true }).catch(() => {});
    logger?.debug(
      `[acp-auth] Failed to create browser-suppression shim directory: ${formatErrorMessage(error)}`
    );
    return { env: nextEnv, cleanup: async () => {} };
  }
}
