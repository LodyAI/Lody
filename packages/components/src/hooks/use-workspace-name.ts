import { useTranslation } from 'react-i18next';
import { usePlatformWorkspaces } from '@lody/platform/react';

/** What this account calls the workspace, for a sentence about it. */
export function useWorkspaceName(workspaceId: string): string {
  const { t } = useTranslation();
  const directory = usePlatformWorkspaces();
  return (
    (directory.status === 'ready' &&
      directory.workspaces.find((workspace) => workspace.id === workspaceId)?.name) ||
    t('e2ee.join.unnamed')
  );
}
