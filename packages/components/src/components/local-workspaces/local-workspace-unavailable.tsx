import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LocalWorkspace } from '@lody/shared/local-workspaces';
import { RouteMessage } from '@/components/route-message';
import { writeLastLocalWorkspace } from '@/lib/app-composition';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { refreshLocalWorkspaces } from '../../providers/local-platform-provider';
import { localWorkspaceErrorText } from './local-workspace-error';

/** Stands in for a local workspace whose folder cannot be used right now. */
export function LocalWorkspaceUnavailable({ workspace }: { workspace: LocalWorkspace }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  const leave = async () => {
    writeLastLocalWorkspace(null);
    await navigate({ to: '/', replace: true });
  };

  const state = workspace.state === 'in-use' ? 'inUse' : workspace.state;
  return (
    <RouteMessage
      gate={null}
      testId="local-workspace-unavailable"
      title={t(`localWorkspace.unavailable.${state}`, { name: workspace.name })}
      description={
        error ?? t(`localWorkspace.unavailable.${state}Help`, { directory: workspace.directory })
      }
      actionLabel={
        workspace.state === 'missing' ? t('localWorkspace.unavailable.locate') : t('common.retry')
      }
      onRetry={() => {
        setError(null);
        void (async () => {
          if (workspace.state === 'missing') {
            const opened = await getIpcServices()?.localWorkspaces.open();
            await refreshLocalWorkspaces();
            if (opened && opened.workspaceId !== workspace.workspaceId) {
              await navigate({
                to: '/$workspaceName/chat',
                params: { workspaceName: opened.workspaceId },
                replace: true,
              });
            }
            return;
          }
          await getIpcServices()?.localWorkspaces.reopen({ workspaceId: workspace.workspaceId });
          await refreshLocalWorkspaces();
        })().catch((cause: unknown) => {
          console.error('Failed to open the local workspace', cause);
          setError(localWorkspaceErrorText(cause, t));
        });
      }}
      secondaryAction={{
        label: t('localWorkspace.unavailable.remove'),
        onClick: () => {
          void (async () => {
            await getIpcServices()?.localWorkspaces.close({ workspaceId: workspace.workspaceId });
            await refreshLocalWorkspaces();
            await leave();
          })().catch((cause: unknown) => {
            console.error('Failed to remove the local workspace', cause);
            setError(localWorkspaceErrorText(cause, t));
          });
        },
      }}
    />
  );
}
