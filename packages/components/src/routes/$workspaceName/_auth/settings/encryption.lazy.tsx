import { createLazyFileRoute } from '@tanstack/react-router';
import { WorkspaceSettings } from '@/components/settings/e2ee/workspace-security';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/encryption')({
  component: EncryptionSettingsRoute,
});

function EncryptionSettingsRoute() {
  const { section } = Route.useSearch();
  return <WorkspaceSettings surface="encryption" section={section} />;
}
