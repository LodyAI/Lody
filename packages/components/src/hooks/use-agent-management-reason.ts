import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MachineViewMeta } from '@lody/shared';
import { userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { agentManagementBlockMessage, resolveAgentManagementBlock } from '@/lib/agent-management';
import { useRealOnlineMachineIds } from './use-machine-online-status';
import { useWorkspaceFeature } from './use-workspace-feature';

/** Undefined when this device may manage the machine's Agents; otherwise what to do instead. */
export function useAgentManagementReason(
  machine: MachineViewMeta | null | undefined,
  ownerName?: string | null
): string | undefined {
  const { t } = useTranslation();
  const encrypted = !useWorkspaceFeature('rpc');
  const localMachineId = useAtomValue(localMachineIdAtom);
  const accountId = useAtomValue(userAtom)?.id;
  const channelAvailable = useAtomValue(activeWorkspaceRuntimeAtom)?.protectedRpcAvailable === true;
  const onlineMachineIds = useRealOnlineMachineIds();
  if (!machine) return undefined;
  const block = resolveAgentManagementBlock({
    encrypted,
    isLocal: machine.id === localMachineId,
    online: onlineMachineIds.has(machine.id),
    channelAvailable,
    accountId,
    machine,
  });
  return (
    block &&
    agentManagementBlockMessage(block, { machine: machine.name || machine.id, owner: ownerName }, t)
  );
}
