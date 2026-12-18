import { createLazyFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { lodyAgentFeatureEnabledAtom } from '@/atoms/settings';
import { WorkspaceHarness } from '@/components/harness/workspace-harness';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/lody-agent')({
  component: LodyAgentSettingsRoute,
});

export function LodyAgentSettingsRoute() {
  const { workspaceName } = Route.useParams();
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);

  if (!lodyAgentEnabled) {
    return (
      <Navigate
        to="/$workspaceName/settings/agents"
        params={{ workspaceName }}
        search={(previous) => previous}
        replace
      />
    );
  }

  return <WorkspaceHarness />;
}
