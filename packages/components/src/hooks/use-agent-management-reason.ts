import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MachineId, MachineViewMeta } from '@lody/shared';
import { userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { agentManagementBlockMessage, resolveAgentManagementBlock } from '@/lib/agent-management';
import { isProvisioningCloudMachineLifecycle } from '@/lib/cloud-machines';
import { resolveMachineAccess, workspaceSecurityContextFromRuntime } from '@/lib/machine-access';
import { useOnlineMachineIds } from './use-machine-online-status';
import { useWorkspaceFeature } from './use-workspace-feature';

/** Undefined when this device may manage the machine's Agents; otherwise what to do instead. */
export function useAgentManagementReason(
  machine: MachineViewMeta | null | undefined,
  ownerName?: string | null
): string | undefined {
  const { t } = useTranslation();
  const ordinaryChannel = useWorkspaceFeature('rpc');
  const localMachineId = useAtomValue(localMachineIdAtom);
  const accountId = useAtomValue(userAtom)?.id;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  // Counts a sleeping cloud machine as online: opening its editor wakes it.
  const onlineMachineIds = useOnlineMachineIds();
  const cloudMachine = useAtomValue(workspaceCloudMachinesByIdAtom).get(machine?.id as MachineId);
  if (!machine) return undefined;
  // It has no version yet, and the screens show its progress instead.
  if (cloudMachine && isProvisioningCloudMachineLifecycle(cloudMachine.lifecycleState))
    return undefined;
  const { isWorkspaceCloudShared, canManageResources } = resolveMachineAccess({
    machineId: machine.id,
    machineOwnerUserId: machine.ownerUserId,
    currentUserId: accountId,
    localMachineId,
    security: workspaceSecurityContextFromRuntime(runtime),
    shareEvidence: { kind: 'meta_only' },
  });
  const sharedCloud = isWorkspaceCloudShared && canManageResources;
  const block = resolveAgentManagementBlock({
    isLocal: machine.id === localMachineId,
    online: onlineMachineIds.has(machine.id),
    channelAvailable: ordinaryChannel || runtime?.protectedRpcAvailable === true,
    accountId,
    sharedCloud,
    machine,
  });
  return (
    block &&
    agentManagementBlockMessage(block, { machine: machine.name || machine.id, owner: ownerName }, t)
  );
}
