import { backUpWorkspace } from './back-up-workspace';
import type {
  RecoveryCancelled,
  RecoveryPort,
  RecoverySetupResult,
  RecoveryUnlockMethod,
  RecoveryUnlockOptions,
} from './recovery-port';
import { type WorkspaceBackup, backupOf } from './workspace-backup';

/**
 * Creates the account's vault, then backs `workspaceId` up from it. Returns nothing when the
 * person stopped before there was a vault. After that the vault stays, so `cancelled` and
 * `failed` leave only the backup to do: trying again must never create a second vault.
 */
export async function createRecoveryVault({
  create,
  onCreated,
  port,
  method,
  workspaceId,
  options,
}: {
  create: () => Promise<
    | RecoveryCancelled
    | {
        readonly outcome: 'created';
        readonly vaultId: string;
        readonly backup?: RecoverySetupResult;
      }
  >;
  onCreated: () => void;
  port: RecoveryPort;
  method: RecoveryUnlockMethod;
  workspaceId?: string;
  options?: RecoveryUnlockOptions;
}): Promise<{ vaultId: string; backup?: WorkspaceBackup } | undefined> {
  const created = await create();
  if (created.outcome !== 'created') return undefined;
  onCreated();
  const { vaultId } = created;
  if (!workspaceId) return { vaultId };
  // A host that backed the workspace up from the vault it had just opened reports it here.
  const backup = created.backup
    ? backupOf(created.backup)
    : await backUpWorkspace(port, workspaceId, method, options);
  return { vaultId, backup };
}
