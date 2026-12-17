import { createLazyFileRoute } from '@tanstack/react-router';
import { WorkspaceHarness } from '@/components/harness/workspace-harness';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/lody-agent')({
  component: WorkspaceHarness,
});
