import type { RecoveryCancelled, RecoverySetupResult } from './recovery-port';

/** Only `done` is committed and verified; `waiting` was sent and is not verified yet. The
 * host could not do it when `failed`; the person stopped it when `cancelled`. */
export type WorkspaceBackup = 'done' | 'waiting' | 'failed' | 'cancelled';

/** How setting up the backup ended. */
export const backupOf = (result: RecoveryCancelled | RecoverySetupResult): WorkspaceBackup =>
  result.outcome === 'cancelled'
    ? 'cancelled'
    : result.outcome === 'Failed'
      ? 'failed'
      : result.outcome === 'Committed' && result.recoverable
        ? 'done'
        : 'waiting';
