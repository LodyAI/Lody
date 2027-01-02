import type {
  RecoveryReplacementPort,
  RecoveryUnlockMethod,
  RecoveryUnlockOptions,
} from './recovery-port';
import type { WorkspaceBackup } from './workspace-backup';

/**
 * Puts a new vault in the place of one the person cannot open any more, for every workspace
 * that opens on this device. `leftOut`: it is in place, but the host did not prove that it
 * opens `workspaceId`. The old one may still open that, so trying again means replacing
 * again: adding the workspace would leave the old one in it.
 */
export async function replaceLostVault(
  replacement: RecoveryReplacementPort,
  workspaceId: string,
  method: RecoveryUnlockMethod,
  options?: RecoveryUnlockOptions
): Promise<WorkspaceBackup | 'leftOut'> {
  const replaced = await replacement.replace({ method, compromised: false, ...options });
  if (replaced.outcome === 'cancelled') return 'cancelled';
  if (replaced.outcome === 'Committed')
    return replaced.proven?.includes(workspaceId) ? 'done' : 'leftOut';
  return replaced.outcome === 'Pending' ? 'waiting' : 'failed';
}
