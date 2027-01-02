import { useMemo } from 'react';
import { useIsLocalComposition } from '@/lib/app-composition';
import { useOrganization } from '@/hooks/useOrganization';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  useCloudPlatformClient,
  useOptionalCloudPlatformQuery,
} from '../../providers/cloud-platform-api';
import { useAuthClient } from '../../providers/convex-provider';

/** Someone in the workspace, as the account's own list names them. Display only. */
export type E2eeWorkspacePerson = { userId: string; role: string; name?: string; email?: string };

/** What the signed-in account can still do about a workspace this device cannot open. None
 * of it needs this device's encryption keys; the server checks ownership and billing on
 * every call, so the page's role reading is only a hint for what to offer. */
export interface E2eeWorkspaceRemoval {
  /** Owner deletion through the signed-in account. Rejects with the server's error, or
   * with a transport error whose outcome is unknown. */
  submit(workspaceId: string): Promise<void>;
  /** Whether the account still lists the workspace: true listed, false gone, null
   * when the list itself could not be read. Answers a removal with an unknown result. */
  listed(workspaceId: string): Promise<boolean | null>;
  /** Best-effort refresh of the account's workspace list after a confirmed removal. */
  refresh(): void;
  /** Who is in the workspace; empty while the account's list does not say. */
  people?(workspaceId: string): readonly E2eeWorkspacePerson[];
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
  const { data: directory } = useOptionalCloudPlatformQuery(
    cloudOperations.e2eeMembers.workspaces,
    {}
  );
  return useMemo(
    () => ({
      submit: async (workspaceId) => {
        await deleteOrganization(workspaceId, { isEncrypted: true });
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
      people: (workspaceId) =>
        (directory?.find(({ id }) => id === workspaceId)?.members ?? []).map(
          ({ userId, role, user }) => ({ userId, role, name: user.name, email: user.email })
        ),
    }),
    [authClient, cloudClient, deleteOrganization, directory, refetchOrganizations]
  );
}
