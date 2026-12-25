import { useMemo } from 'react';
import { useIsLocalComposition } from '@/lib/app-composition';
import { useOrganization } from '@/hooks/useOrganization';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useCloudPlatformClient } from '../../providers/cloud-platform-api';
import { useAuthClient } from '../../providers/convex-provider';

/** The account workspace removals the lost-access page may start. Neither
 * needs this device's encryption keys; the server checks ownership and billing on
 * every call, so the page's role reading is only a hint for which one to offer. */
export interface E2eeWorkspaceRemoval {
  /** Whether non-owner self-leave is supported by the backend for encrypted workspaces. */
  readonly canLeave?: boolean;
  /** Owner deletion or member leave through the signed-in account. Rejects with
   * the server's error, or with a transport error whose outcome is unknown. */
  submit(kind: 'delete' | 'leave', workspaceId: string): Promise<void>;
  /** Whether the account still lists the workspace: true listed, false gone, null
   * when the list itself could not be read. Answers a removal with an unknown result. */
  listed(workspaceId: string): Promise<boolean | null>;
  /** Best-effort refresh of the account's workspace list after a confirmed removal. */
  refresh(): void;
}

/** Undefined in a local workspace, which has no account workspaces to remove. */
export function useE2eeWorkspaceRemoval(): E2eeWorkspaceRemoval | undefined {
  // One provider tree never changes its platform kind, so hook order stays stable.
  if (useIsLocalComposition()) return undefined;
  // oxlint-disable-next-line rules-of-hooks
  return useCloudWorkspaceRemoval();
}

function useCloudWorkspaceRemoval(): E2eeWorkspaceRemoval {
  const { deleteOrganization, refetchOrganizations } = useOrganization();
  const authClient = useAuthClient();
  const cloudClient = useCloudPlatformClient();
  return useMemo(
    () => ({
      canLeave: false,
      submit: async (kind, workspaceId) => {
        if (kind === 'delete') {
          await deleteOrganization(workspaceId, { isEncrypted: true });
          return;
        }
        throw new Error(
          'Non-owner members cannot leave an encrypted workspace directly; ask an owner or admin to remove you from Encryption Settings.'
        );
      },
      listed: async (workspaceId) => {
        try {
          const { data, error } = await authClient.organization.list({
            fetchOptions: { disableSignal: true },
          });
          if (error || !Array.isArray(data)) return null;
          if (data.some((organization) => organization.id === workspaceId)) return true;
          const encrypted = await cloudClient.query(cloudOperations.e2eeMembers.workspaces, {});
          return encrypted.some((workspace) => workspace.id === workspaceId);
        } catch {
          return null;
        }
      },
      refresh: () => {
        void Promise.resolve()
          .then(() => refetchOrganizations())
          .catch((error: unknown) => console.warn('Workspace list refresh failed', error));
      },
    }),
    [authClient, cloudClient, deleteOrganization, refetchOrganizations]
  );
}
