import { runCommandTextLegacy } from './process';

/**
 * Keeps a directory that holds an encrypted workspace's plaintext out of system
 * backups. The server only ever sees ciphertext, but this device stores
 * plaintext, and a backup would keep it after it is deleted here (or after the
 * device loses access). Local (OSS) workspaces must never be excluded: the
 * system backup is the only other copy of their data.
 *
 * macOS: the sticky Time Machine exclusion, the extended attribute below with
 * the exact bytes `tmutil addexclusion` (without `-p`) writes. It is what
 * `NSURLIsExcludedFromBackupKey` sets, travels with the directory and covers
 * files created in it later (SQLite `-wal`/`-shm`). Writing the attribute takes
 * milliseconds; `tmutil` itself can take over ten seconds. The result is read
 * back from the attribute, never inferred from an exit status. Windows and Linux
 * have no system-wide equivalent; their backup tools keep their own lists.
 */
export type BackupExclusionResult = 'excluded' | 'unsupported' | 'failed';

export interface BackupExcluder {
  /** Best effort and idempotent; never throws, so opening storage never waits on it. */
  exclude(directory: string): Promise<BackupExclusionResult>;
}

export const BACKUP_EXCLUDE_ATTRIBUTE = 'com.apple.metadata:com_apple_backup_excludeItem';
/** Binary plist of the string `com.apple.backupd`, as `tmutil addexclusion` writes it. */
export const BACKUP_EXCLUDE_VALUE_HEX =
  '62706c69737430305f1011636f6d2e6170706c652e6261636b757064' +
  '0800000000000001010000000000000001000000000000000000000000000000' +
  '1c';

type RunText = typeof runCommandTextLegacy;

/** The attribute's value as lowercase hex, or null when the item has none. */
export async function readBackupExclusionAttribute(path: string, run: RunText = runCommandTextLegacy) {
  const { code, stdout } = await run({
    command: '/usr/bin/xattr',
    args: ['-px', BACKUP_EXCLUDE_ATTRIBUTE, path],
    timeout: '10 seconds',
    check: 'none',
  });
  return code === 0 ? stdout.replace(/\s+/g, '').toLowerCase() : null;
}

export function createSystemBackupExcluder(
  options: { platform?: NodeJS.Platform; run?: RunText; onFailure?: (error: unknown) => void } = {}
): BackupExcluder {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runCommandTextLegacy;
  const done = new Map<string, Promise<BackupExclusionResult>>();
  const excluded = async (directory: string) =>
    (await readBackupExclusionAttribute(directory, run)) === BACKUP_EXCLUDE_VALUE_HEX;
  const mark = async (directory: string): Promise<BackupExclusionResult> => {
    if (await excluded(directory)) return 'excluded';
    await run({
      command: '/usr/bin/xattr',
      args: ['-wx', BACKUP_EXCLUDE_ATTRIBUTE, BACKUP_EXCLUDE_VALUE_HEX, directory],
      timeout: '10 seconds',
      check: 'none',
    }).catch((error: unknown) => options.onFailure?.(error));
    if (await excluded(directory)) return 'excluded';
    options.onFailure?.(new Error('backup_exclusion_not_set'));
    return 'failed';
  };
  return {
    exclude(directory) {
      if (platform !== 'darwin') return Promise.resolve('unsupported');
      let pending = done.get(directory);
      if (!pending) {
        pending = mark(directory).catch((error: unknown) => {
          options.onFailure?.(error);
          return 'failed' as const;
        });
        pending.then((result) => {
          if (result === 'failed') done.delete(directory);
        });
        done.set(directory, pending);
      }
      return pending;
    },
  };
}

let systemExcluder: BackupExcluder | undefined;
/** The process-wide excluder for the running platform. */
export const systemBackupExcluder = (): BackupExcluder =>
  (systemExcluder ??= createSystemBackupExcluder());
