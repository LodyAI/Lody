import { runCommandTextLegacy } from './process';

/**
 * Keeps a directory that holds an encrypted workspace's plaintext out of system
 * backups. The server only ever sees ciphertext, but this device stores
 * plaintext, and a backup would keep it after it is deleted here (or after the
 * device loses access). Local (OSS) workspaces must never be excluded: the
 * system backup is the only other copy of their data.
 *
 * macOS: the sticky Time Machine exclusion `tmutil addexclusion` writes without
 * `-p`, the same extended attribute as `NSURLIsExcludedFromBackupKey`. It travels
 * with the directory, covers files created in it later (SQLite `-wal`/`-shm`),
 * needs no administrator rights and shows no prompt. Windows and Linux have no
 * system-wide equivalent; their backup tools have their own exclusion lists.
 */
export type BackupExclusionResult = 'excluded' | 'unsupported' | 'failed';

export interface BackupExcluder {
  /** Best effort and idempotent; never throws, so opening storage never waits on it. */
  exclude(directory: string): Promise<BackupExclusionResult>;
}

type RunText = typeof runCommandTextLegacy;

export function createSystemBackupExcluder(
  options: { platform?: NodeJS.Platform; run?: RunText; onFailure?: (error: unknown) => void } = {}
): BackupExcluder {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runCommandTextLegacy;
  const done = new Map<string, Promise<BackupExclusionResult>>();
  return {
    exclude(directory) {
      if (platform !== 'darwin') return Promise.resolve('unsupported');
      let pending = done.get(directory);
      if (!pending) {
        pending = run({
          command: '/usr/bin/tmutil',
          args: ['addexclusion', directory],
          timeout: '10 seconds',
          check: 'exit-0',
        }).then(
          () => 'excluded' as const,
          (error: unknown) => {
            done.delete(directory);
            options.onFailure?.(error);
            return 'failed' as const;
          }
        );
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
