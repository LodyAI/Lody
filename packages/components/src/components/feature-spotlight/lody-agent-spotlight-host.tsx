import { lazy, Suspense, useContext, useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { machineSupportsProviderSetupProtocol } from '@lody/shared';
import {
  activeWorkspaceRuntimeAtom,
  currentWorkspaceSlugAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
  getMachineMetaMapAtom,
  lodyAgentSpotlightEnabledAtom,
  lodyAgentSpotlightSeenAtom,
} from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { localMachineIdAtom, localProbeAttemptedAtom } from '@/atoms/local-probe';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { WorkspaceWindowOwnerContext } from '@/lib/desktop-window';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

const LazyLodyAgentSpotlightDialog = lazy(() =>
  import('./lody-agent-spotlight-dialog').then((module) => ({
    default: module.LodyAgentSpotlightDialog,
  }))
);

export function LodyAgentSpotlightHost() {
  const isWindowOwner = useContext(WorkspaceWindowOwnerContext);
  const enabled = useAtomValue(lodyAgentSpotlightEnabledAtom);
  const [seen, setSeen] = useAtom(lodyAgentSpotlightSeenAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const docMetaCacheReady = useAtomValue(docMetaCacheReadyAtom);
  const machines = useAtomValue(getMachineMetaMapAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const currentAccountId = useWorkspaceLocalAccountId();
  const convexAuth = useOptionalAuthenticatedConvex();
  const { openSettings } = useOpenSettings();

  const allMachineIds = useMemo(() => [...machines.keys()], [machines]);
  const manageableMachineIds = useMemo(
    () =>
      [...machines.values()]
        .filter(
          (machine) =>
            machineSupportsProviderSetupProtocol(machine) &&
            (machine.id === localMachineId ||
              (Boolean(currentAccountId) &&
                (!machine.ownerUserId || machine.ownerUserId === currentAccountId)))
        )
        .map((machine) => machine.id),
    [currentAccountId, localMachineId, machines]
  );

  const flockState = useMachineFlockAgentConfigsForMachineIds(allMachineIds);
  const configs = useAtomValue(getAllAgentConfigAtom);
  const setups = useAtomValue(getAllProviderSetupsAtom);

  const alreadyConfigured =
    configs.some((config) => config.cliType === 'builtin' && config.agentType === 'sorbet') ||
    setups.some(
      (setup) => setup.config.cliType === 'builtin' && setup.config.agentType === 'sorbet'
    );
  const hasManageableMachine = manageableMachineIds.length > 0;
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const localProbeReady = !isElectron || localProbeAttempted;
  const authReady = convexAuth?.isLoading !== true;
  const metaReady = authReady && (!runtime || docMetaCacheReady);
  const flockHydrated =
    !runtime?.repo?.openFlockDoc ||
    allMachineIds.every(
      (machineId) =>
        flockState.remoteSyncedMachineIds.has(machineId) ||
        flockState.localFailedMachineIds.has(machineId)
    );
  const hydrated = metaReady && localProbeReady && flockHydrated;
  const isE2e = typeof window !== 'undefined' && window.__LODY_E2E__ === true;
  const open =
    !isE2e &&
    isWindowOwner &&
    enabled &&
    !seen &&
    Boolean(workspaceSlug) &&
    hydrated &&
    hasManageableMachine &&
    !alreadyConfigured;
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
    }
  }, [open]);

  if (!open && !mounted) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyLodyAgentSpotlightDialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setSeen(true);
          }
        }}
        onConfigure={() => {
          setSeen(true);
          openSettings('lody-agent');
        }}
      />
    </Suspense>
  );
}
