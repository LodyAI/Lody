import { useEffect } from 'react';
import { createLazyFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import type { MachineId } from '@lody/shared';
import { lodyAgentFeatureEnabledAtom, settingsContextAtom } from '@/atoms/settings';
import { WorkspaceHarness } from '@/components/harness/workspace-harness';
import { useIsMobile } from '@/hooks/use-mobile';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/lody-agent')({
  component: LodyAgentSettingsRoute,
});

export function LodyAgentSettingsRoute() {
  const { workspaceName } = Route.useParams();
  const search = Route.useSearch();
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const isMobile = useIsMobile();
  const setContext = useSetAtom(settingsContextAtom);

  useEffect(() => {
    if (!isMobile || !search.machine) return;
    setContext({ machineId: search.machine as MachineId });
  }, [isMobile, search.machine, setContext]);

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
