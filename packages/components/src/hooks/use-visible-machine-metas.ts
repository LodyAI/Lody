import { useLegacyWorkspaceQuery } from '@/hooks/use-legacy-workspace-query';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';
import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  ACP_CAPABILITY_ROW_FAMILIES,
  type MachineFlockRowFamily,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { workspaceCloudMachinesAtom } from '@/atoms/cloud-machines';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { realOnlineMachineIdsAtom } from '@/atoms/presence';
import { useMachineFlockRowsByMachineIdsState } from '@/hooks/use-machine-flock-rows';
import {
  canRunAuthedWorkspaceQuery,
  isAuthedWorkspaceQueryLoading,
} from '@/lib/authed-convex-query';
import { mergeMachineFlockMachineMeta } from '@/lib/machine-flock-machine-meta-overlay';
import {
  buildVisibleMachineIndex,
  type MachineVisibilityAccess,
  type VisibleMachineIndex,
} from '@/lib/visible-machine-index';
import { useAuthenticatedConvex } from './use-authenticated-convex';
import { useEncryptedSharedMachines } from './use-encrypted-shared-machines';
import { useResolvedWorkspaceScope } from './use-resolved-workspace-scope';

export type { MachineVisibilityAccess };

const EMPTY_ACCESS_ROWS: MachineVisibilityAccess[] = [];

type UseVisibleMachineMetasOptions = {
  includeMachineFlock?: boolean;
  syncMachineFlock?: boolean;
  machineFlockFamilies?: readonly MachineFlockRowFamily[];
  workspaceId?: WorkspaceId | null;
  enabled?: boolean;
};

let defaultMachineFlockFamilies: readonly MachineFlockRowFamily[] | undefined;
const getDefaultMachineFlockFamilies = (): readonly MachineFlockRowFamily[] => {
  defaultMachineFlockFamilies ??= [
    'localProject',
    'deleteLocalProjectCommand',
    ...ACP_CAPABILITY_ROW_FAMILIES,
    'rateLimit',
  ] as const satisfies readonly MachineFlockRowFamily[];
  return defaultMachineFlockFamilies;
};

export type VisibleMachineMetas = VisibleMachineIndex & {
  /** Machine ids backed by real Convex access rows; excludes the local owner fallback. */
  convexAuthorizedMachineIds: ReadonlySet<MachineId>;
  machineFlockRemoteSyncedMachineIds: ReadonlySet<MachineId>;
};

export function useVisibleMachineMetas(
  options: UseVisibleMachineMetasOptions = {}
): VisibleMachineMetas {
  const includeMachineFlock = options.includeMachineFlock ?? true;
  const syncMachineFlock = options.syncMachineFlock ?? true;
  const { workspaceId, enabled } = useResolvedWorkspaceScope(options);
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useAuthenticatedConvex();
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const legacyQueriesEnabled = legacyQueryStatus === 'allowed';
  const canQuery =
    enabled && legacyQueriesEnabled && canRunAuthedWorkspaceQuery(workspaceId, isAuthenticated);
  const rawMachines = useAtomValue(getMachineMetaMapAtom);
  const cloudMachines = useAtomValue(workspaceCloudMachinesAtom);
  const realOnlineMachineIds = useAtomValue(realOnlineMachineIdsAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const queriedAccessRows = useLegacyWorkspaceQuery(
    cloudOperations.machines.listVisibleMachines,
    enabled && legacyQueriesEnabled && workspaceId ? { workspaceId } : 'skip'
  );
  const rawAccessRows =
    enabled && legacyQueriesEnabled ? (queriedAccessRows ?? EMPTY_ACCESS_ROWS) : EMPTY_ACCESS_ROWS;
  const isLoading =
    !enabled ||
    legacyQueryStatus === 'pending' ||
    (legacyQueriesEnabled &&
      isAuthedWorkspaceQueryLoading({
        workspaceId,
        isConvexAuthLoading,
        canQuery,
        queryResult: queriedAccessRows,
      }));

  // Encrypted workspaces skip ordinary access rows. Verified owner-signed policy views
  // supply sharedWithTeam for both owned and other members' machines; they never enter
  // the Convex-backed set. Only other members' machines populate sharedProjectIdsByMachineId
  // so owned machines remain in management surfaces and keep their unshared local projects.
  const encryptedShared = useEncryptedSharedMachines({
    workspaceId: workspaceId ?? null,
    currentUserId: enabled ? currentUserId : null,
    rawMachines,
    enabled: enabled && !legacyQueriesEnabled,
  });
  const accessRows = useMemo(() => {
    if (encryptedShared.size === 0) return rawAccessRows;
    const shared: MachineVisibilityAccess[] = [];
    for (const machineId of encryptedShared.keys()) {
      const ownerUserId = rawMachines.get(machineId)?.ownerUserId;
      if (ownerUserId) shared.push({ machineId, ownerUserId, sharedWithTeam: true, updatedAt: 1 });
    }
    return [...rawAccessRows, ...shared];
  }, [encryptedShared, rawAccessRows, rawMachines]);
  const sharedProjectIdsByMachineId = useMemo(() => {
    const next = new Map<MachineId, readonly string[]>();
    for (const [machineId, value] of encryptedShared) {
      const ownerUserId = rawMachines.get(machineId)?.ownerUserId;
      if (ownerUserId && ownerUserId !== currentUserId) next.set(machineId, value.projects);
    }
    return next;
  }, [currentUserId, encryptedShared, rawMachines]);

  const baseVisibleIndex = useMemo(
    () =>
      buildVisibleMachineIndex({
        rawMachines,
        convexAccessRows: accessRows,
        currentUserId: enabled ? currentUserId : null,
        isLoading,
        cloudMachines: enabled && legacyQueriesEnabled ? cloudMachines : undefined,
      }),
    [
      enabled,
      legacyQueriesEnabled,
      rawMachines,
      accessRows,
      currentUserId,
      isLoading,
      cloudMachines,
    ]
  );
  const convexAuthorizedMachineIds = useMemo(
    () => new Set(rawAccessRows.map((row) => row.machineId as MachineId)),
    [rawAccessRows]
  );
  const visibleMachineIds = useMemo(
    () => [...baseVisibleIndex.machines.keys()],
    [baseVisibleIndex.machines]
  );
  const onlineVisibleMachineIds = useMemo(
    () => visibleMachineIds.filter((machineId) => realOnlineMachineIds.has(machineId)),
    [realOnlineMachineIds, visibleMachineIds]
  );
  const {
    rowsByMachineId: machineFlockRowsByMachineId,
    remoteSyncedMachineIds: machineFlockRemoteSyncedMachineIds,
  } = useMachineFlockRowsByMachineIdsState(
    includeMachineFlock && enabled ? visibleMachineIds : [],
    {
      families: options.machineFlockFamilies ?? getDefaultMachineFlockFamilies(),
      syncRemote: enabled && syncMachineFlock,
      remoteMachineIds: enabled ? onlineVisibleMachineIds : [],
    }
  );
  const visibleMachinesWithFlockMeta = useMemo(
    () =>
      includeMachineFlock
        ? mergeMachineFlockMachineMeta(baseVisibleIndex.machines, machineFlockRowsByMachineId)
        : baseVisibleIndex.machines,
    [baseVisibleIndex.machines, includeMachineFlock, machineFlockRowsByMachineId]
  );

  return useMemo(
    () => ({
      ...baseVisibleIndex,
      convexAuthorizedMachineIds,
      machines: visibleMachinesWithFlockMeta,
      machineFlockRemoteSyncedMachineIds,
      sharedProjectIdsByMachineId,
    }),
    [
      baseVisibleIndex,
      convexAuthorizedMachineIds,
      machineFlockRemoteSyncedMachineIds,
      sharedProjectIdsByMachineId,
      visibleMachinesWithFlockMeta,
    ]
  );
}
