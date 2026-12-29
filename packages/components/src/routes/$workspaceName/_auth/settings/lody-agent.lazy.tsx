import { useEffect } from 'react';
import { createLazyFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import type { MachineId } from '@lody/shared';
import { lodyAgentFeatureEnabledAtom, settingsSelectedMachineIdAtom } from '@/atoms/settings';
import { WorkspaceHarness } from '@/components/harness/workspace-harness';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/lody-agent')({
  component: LodyAgentSettingsRoute,
});

export function LodyAgentSettingsRoute() {
  const { workspaceName } = Route.useParams();
  const search = Route.useSearch();
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const setSelectedMachineId = useSetAtom(settingsSelectedMachineIdAtom);

  useEffect(() => {
    if (!search.machine) return;
    setSelectedMachineId(search.machine as MachineId);
  }, [search.machine, setSelectedMachineId]);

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
