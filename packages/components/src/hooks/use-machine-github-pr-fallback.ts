import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import {
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsGitHostControl,
  machineSupportsProtocolCapability,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { usePlatform } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localCliStartingAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { realOnlineMachineIdsAtom } from '@/atoms/presence';
import { useVisibleMachineIdSet } from './use-visible-session-metas';
import { useVisibleMachineMetas } from './use-visible-machine-metas';
import {
  useLegacyWorkspaceQueryStatus,
  type LegacyWorkspaceQueryStatus,
} from './use-workspace-feature';

export type ResolveGitHubPrFallbackMachineInput = {
  isLocalPlatform: boolean;
  workspaceId?: string | null;
  legacyStatus: LegacyWorkspaceQueryStatus;
  runtimeWorkspaceId?: string | null;
  runtimeContentMode?: string | null;
  runtimeProtectedRpcAvailable?: boolean;
  preferredMachineId?: MachineId | null;
  localMachineId: MachineId | null;
  localCliStarting: boolean;
  realOnlineMachineIds: ReadonlySet<MachineId>;
  visibleMachines: ReadonlyMap<MachineId, Pick<MachineViewMeta, 'id' | 'protocolCapabilities'>>;
  ownedMachineIds: ReadonlySet<MachineId>;
  encryptedSharedMachineIds?: ReadonlySet<MachineId>;
};

/**
 * Resolves a machine eligible to run owner-only `machine/git-host-control` v4
 * GitHub PR reads (`github-pr-get-details` / `github-pr-get-changes` /
 * `github-pr-get-file-content`) using local `gh` credentials.
 *
 * Security invariants (matching `resolveMachinePrFetchCandidates`):
 * - Requires `activeWorkspaceRuntimeAtom` to match `workspaceId`.
 * - Same-computer `localMachineId` is eligible whenever reachable and `gitHostControl >= 4`
 *   (uses local IPC directly).
 * - Remote machines are NEVER used over plaintext RPC; only owned, non-shared online
 *   machines in an unlocked E2EE workspace with `e2eeRemoteControl` + `gitHostControl >= 4`
 *   are eligible.
 */
export function resolveGitHubPrFallbackMachineId({
  isLocalPlatform,
  workspaceId,
  legacyStatus,
  runtimeWorkspaceId,
  runtimeContentMode,
  runtimeProtectedRpcAvailable,
  preferredMachineId,
  localMachineId,
  localCliStarting,
  realOnlineMachineIds,
  visibleMachines,
  ownedMachineIds,
  encryptedSharedMachineIds,
}: ResolveGitHubPrFallbackMachineInput): MachineId | null {
  if (!runtimeWorkspaceId) return null;
  if (workspaceId && runtimeWorkspaceId !== workspaceId) return null;

  const isEncryptedWorkspace =
    !isLocalPlatform && (legacyStatus === 'blocked' || runtimeContentMode === 'e2ee');

  const isEligible = (machineId: MachineId): boolean => {
    const machine = visibleMachines.get(machineId);
    if (!machine || !machineSupportsGitHostControl(machine, 4)) return false;
    const isLocal = machineId === localMachineId;
    const isReachable = (isLocal && !localCliStarting) || realOnlineMachineIds.has(machineId);
    if (!isReachable) return false;
    if (isLocal) return true;
    if (!isEncryptedWorkspace) return false;
    const isOwned = ownedMachineIds.has(machineId);
    const isEncryptedShared = Boolean(encryptedSharedMachineIds?.has(machineId));
    return (
      runtimeContentMode === 'e2ee' &&
      runtimeProtectedRpcAvailable === true &&
      isOwned &&
      !isEncryptedShared &&
      machineSupportsProtocolCapability(machine, MACHINE_PROTOCOL_CAPABILITIES.e2eeRemoteControl)
    );
  };

  if (localMachineId && isEligible(localMachineId)) {
    return localMachineId;
  }
  if (preferredMachineId && isEligible(preferredMachineId)) {
    return preferredMachineId;
  }
  for (const machineId of visibleMachines.keys()) {
    if (isEligible(machineId)) return machineId;
  }
  return null;
}

export function useMachineGitHubPrFallbackMachineId(input: {
  workspaceId?: string | null;
  preferredMachineId?: MachineId | null;
}): MachineId | null {
  const platform = usePlatform();
  const isLocalPlatform = platform.kind === 'local';
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localCliStarting = useAtomValue(localCliStartingAtom);
  const realOnlineMachineIds = useAtomValue(realOnlineMachineIdsAtom);
  const legacyStatus = useLegacyWorkspaceQueryStatus(input.workspaceId);
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const { ownedMachineIds } = useVisibleMachineIdSet();
  const encryptedSharedMachineIds = useMemo<ReadonlySet<MachineId>>(
    () => new Set(visibleMachineIndex.sharedProjectIdsByMachineId?.keys() ?? []),
    [visibleMachineIndex.sharedProjectIdsByMachineId]
  );

  return useMemo(
    () =>
      resolveGitHubPrFallbackMachineId({
        isLocalPlatform,
        workspaceId: input.workspaceId,
        legacyStatus,
        runtimeWorkspaceId: runtime?.workspaceId ?? null,
        runtimeContentMode: runtime?.contentMode ?? null,
        runtimeProtectedRpcAvailable: runtime?.protectedRpcAvailable === true,
        preferredMachineId: input.preferredMachineId,
        localMachineId,
        localCliStarting,
        realOnlineMachineIds,
        visibleMachines: visibleMachineIndex.machines,
        ownedMachineIds,
        encryptedSharedMachineIds,
      }),
    [
      encryptedSharedMachineIds,
      input.preferredMachineId,
      input.workspaceId,
      isLocalPlatform,
      legacyStatus,
      localCliStarting,
      localMachineId,
      ownedMachineIds,
      realOnlineMachineIds,
      runtime?.contentMode,
      runtime?.protectedRpcAvailable,
      runtime?.workspaceId,
      visibleMachineIndex.machines,
    ]
  );
}
