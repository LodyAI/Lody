import type { RecoveryPort, RecoveryUnlockMethod, RecoveryUnlockOptions } from './recovery-port';
import { type WorkspaceBackup, backupOf } from './workspace-backup';

/** Backs one workspace up from the account's vault. Dismissing the system prompt is a
 * choice, so it is an outcome, never an error. */
export async function backUpWorkspace(
  port: RecoveryPort,
  workspaceId: string,
  method?: RecoveryUnlockMethod,
  options?: RecoveryUnlockOptions
): Promise<WorkspaceBackup> {
  try {
    return backupOf(await port.setupWorkspace(workspaceId, method, options));
  } catch (error) {
    if (error instanceof Error && error.message.includes('e2ee_recovery_cancelled'))
      return 'cancelled';
    throw error;
  }
}
