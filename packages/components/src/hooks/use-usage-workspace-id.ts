import { useAtomValue } from 'jotai';
import { userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import { useOrganization } from '@/hooks/useOrganization';

/** The current workspace once its usage may be read by the current account; `null` until then. */
export function useUsageWorkspaceId(): string | null {
  const { activeOrganization } = useOrganization();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  // Removal clears the atom before Better Auth drops its stale active organization.
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(currentWorkspaceId);
  const mode = useAtomValue(workspaceContentModeAtom);
  const accountId = useAtomValue(userAtom)?.id;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const encryptedUsageEnabled =
    Boolean(accountId) &&
    mode?.descriptor &&
    mode?.accountId === accountId &&
    mode?.workspaceId === currentWorkspaceId &&
    mode?.workspaceSlug === workspaceSlug &&
    mode?.descriptor?.workspaceId === currentWorkspaceId &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee';
  return (legacyQueryStatus === 'allowed' || encryptedUsageEnabled) &&
    activeOrganization?.id === currentWorkspaceId
    ? currentWorkspaceId
    : null;
}
