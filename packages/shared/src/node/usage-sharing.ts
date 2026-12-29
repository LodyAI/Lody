import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  watch,
  watchFile,
  unwatchFile,
  type FSWatcher,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getLodyDataDir } from './installation-profile';

function preferencePath(): string {
  return join(getLodyDataDir('cloud'), 'usage-sharing');
}

export function isEnvUsageSharingDisabled(): boolean {
  const disable = process.env.LODY_DISABLE_USAGE_SHARING?.trim().toLowerCase();
  return disable === '1' || disable === 'true' || process.env.DO_NOT_TRACK?.trim() === '1';
}

function storedRevision(): string | null {
  if (isEnvUsageSharingDisabled()) return null;
  try {
    const choice = readFileSync(preferencePath(), 'utf8');
    return /^on:[0-9a-f-]{36}$/.test(choice) ? choice : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'default' : null;
  }
}

export function desktopUsageChoice(): boolean | null {
  const revision = storedRevision();
  return revision === 'default' ? null : revision !== null;
}

export function usageSharingRevision(requireChoice = false): string | null {
  const revision = storedRevision();
  return requireChoice && revision === 'default' ? null : revision;
}

// One unreferenced directory watcher per process. The desktop replaces the
// preference atomically, so watching the file itself would miss later writes.
// Read once at startup and after invalidation, never once per Streams page.
let watcher: FSWatcher | undefined;
let watchedDirectory: string | undefined;
let cached: string | null | undefined;
let dirty = true;
let generation = 0;
let blockedByWriteFailure = false;

export function liveUsageSharingRevision(): number | null {
  if (isEnvUsageSharingDisabled() || blockedByWriteFailure) {
    cached = undefined;
    dirty = true;
    return null;
  }
  const directory = getLodyDataDir('cloud');
  if (directory !== watchedDirectory) {
    watcher?.close();
    watchedDirectory = directory;
    cached = undefined;
    watcher = undefined;
    dirty = true;
    try {
      const active = watch(directory, { persistent: false }, (_, name) => {
        if (name === null || name === 'usage-sharing') dirty = true;
      });
      // Some sandboxed filesystems silently drop native events. One unref'ed
      // asynchronous stat per interval also catches replacements there.
      const path = join(directory, 'usage-sharing');
      const invalidate = () => {
        dirty = true;
      };
      active.on('error', () => active.close());
      active.on('close', () => {
        unwatchFile(path, invalidate);
        if (watcher === active) watcher = undefined;
      });
      try {
        watchFile(path, { persistent: false, interval: 500 }, invalidate);
      } catch {
        active.close();
        return null;
      }
      watcher = active;
    } catch {
      // Without a reliable change signal don't cache permission to collect.
      return null;
    }
  }
  if (!watcher) return null;
  if (dirty) {
    const next = storedRevision();
    if (next !== cached) generation++;
    cached = next;
    dirty = false;
  }
  return cached === null ? null : generation;
}

export function writeUsageSharing(enabled: boolean): void {
  if (enabled && !blockedByWriteFailure && desktopUsageChoice() === true) return;
  if (!enabled) blockedByWriteFailure = true;
  mkdirSync(getLodyDataDir('cloud'), { recursive: true });
  const path = preferencePath();
  const revision = randomUUID();
  const temporary = path + '.' + revision;
  writeFileSync(temporary, enabled ? 'on:' + revision : 'off', { mode: 0o600 });
  renameSync(temporary, path);
  blockedByWriteFailure = false;
  if (!watcher) watchedDirectory = undefined;
  dirty = true;
}

export function syncAccountUsageSharing(enabled: boolean): void {
  if (isEnvUsageSharingDisabled()) return;
  writeUsageSharing(enabled);
}
