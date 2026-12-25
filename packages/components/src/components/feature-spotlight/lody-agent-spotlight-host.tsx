import { lazy, Suspense, useContext, useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import {
  currentWorkspaceSlugAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
  getMachineMetaMapAtom,
  lodyAgentBetaEnabledAtom,
  lodyAgentFeatureEnabledAtom,
  lodyAgentSpotlightEnabledAtom,
  lodyAgentSpotlightSeenAtom,
} from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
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
  const featureEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const betaOptIn = useAtomValue(lodyAgentBetaEnabledAtom);
  const spotlightEnabled = useAtomValue(lodyAgentSpotlightEnabledAtom);
  const enabled = featureEnabled && betaOptIn && spotlightEnabled;
  const [seen, setSeen] = useAtom(lodyAgentSpotlightSeenAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const configs = useAtomValue(getAllAgentConfigAtom);
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const machines = useAtomValue(getMachineMetaMapAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const currentAccountId = useWorkspaceLocalAccountId();
  const { openSettings } = useOpenSettings();

  const alreadyConfigured =
    configs.some((config) => config.cliType === 'builtin' && config.agentType === 'sorbet') ||
    setups.some(
      (setup) => setup.config.cliType === 'builtin' && setup.config.agentType === 'sorbet'
    );
  const hasManageableMachine =
    machines.size === 0 ||
    !currentAccountId ||
    [...machines.values()].some(
      (machine) =>
        machine.id === localMachineId ||
        !machine.ownerUserId ||
        machine.ownerUserId === currentAccountId
    );
  const isE2e = typeof window !== 'undefined' && window.__LODY_E2E__ === true;
  const open =
    !isE2e &&
    isWindowOwner &&
    enabled &&
    !seen &&
    Boolean(workspaceSlug) &&
    !alreadyConfigured &&
    hasManageableMachine;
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
