import { useMemo } from 'react';
import { useAtomValue, type useStore } from 'jotai';
import { usePlatformWorkspaces } from '@lody/platform/react';
import type { MachineId, MachineViewMeta } from '@lody/shared';
import { userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import {
  isWorkspaceAdminRole,
  resolveMachineAccess,
  workspaceSecurityContextFromLegacyStatus,
  workspaceSecurityContextFromRuntime,
  type CloudMachineShareEvidence,
  type MachineAccess,
  type MachineAccessVisibilityRow,
  type WorkspaceSecurityContext,
} from '@/lib/machine-access';

/** Returns whether the signed-in user is an owner/admin of the active workspace. */
export function useIsWorkspaceAdmin(workspaceId?: string | null): boolean {
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const resolvedWorkspaceId = workspaceId === undefined ? currentWorkspaceId : workspaceId;
  const workspacesState = usePlatformWorkspaces();
  return useMemo(() => {
    if (workspacesState.status !== 'ready' || !resolvedWorkspaceId) return false;
    const role = workspacesState.workspaces.find((ws) => ws.id === resolvedWorkspaceId)?.role;
    return isWorkspaceAdminRole(role);
  }, [resolvedWorkspaceId, workspacesState]);
}

/** Resolve fail-closed workspace security context from admission status. */
export function useWorkspaceSecurityContext(workspaceId?: string | null): WorkspaceSecurityContext {
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const resolvedWorkspaceId = workspaceId === undefined ? currentWorkspaceId : workspaceId;
  const status = useLegacyWorkspaceQueryStatus(resolvedWorkspaceId);
  return useMemo(
    () => workspaceSecurityContextFromLegacyStatus(resolvedWorkspaceId, status),
    [resolvedWorkspaceId, status]
  );
}

/** Resolve unified access flags for one machine from React workspace/session state. */
export function useMachineAccess(args: {
  readonly machineId?: MachineId | null;
  readonly machineOwnerUserId: string | null | undefined;
  readonly currentUserId?: string | null;
  readonly workspaceId?: string | null;
  readonly shareEvidence: CloudMachineShareEvidence;
  readonly isWorkspaceAdmin?: boolean;
}): MachineAccess {
  const security = useWorkspaceSecurityContext(args.workspaceId);
  const storeUserId = useAtomValue(userAtom)?.id ?? null;
  const localMachineId = useAtomValue(localMachineIdAtom);
  const currentUserId = args.currentUserId === undefined ? storeUserId : args.currentUserId;

  return useMemo(
    () =>
      resolveMachineAccess({
        machineId: args.machineId,
        machineOwnerUserId: args.machineOwnerUserId,
        currentUserId,
        localMachineId,
        security,
        shareEvidence: args.shareEvidence,
        isWorkspaceAdmin: args.isWorkspaceAdmin,
      }),
    [
      args.machineId,
      args.machineOwnerUserId,
      currentUserId,
      localMachineId,
      security,
      args.shareEvidence,
      args.isWorkspaceAdmin,
    ]
  );
}

/** Resolve a lookup map of `MachineAccess` keyed by `MachineId`. */
export function useMachineAccessMap(args: {
  readonly machines: ReadonlyMap<MachineId, Pick<MachineViewMeta, 'id' | 'ownerUserId'>>;
  readonly accessByMachineId: ReadonlyMap<MachineId, MachineAccessVisibilityRow>;
  readonly requireRegistered?: boolean;
  readonly workspaceId?: string | null;
  readonly currentUserId?: string | null;
  readonly isWorkspaceAdmin?: boolean;
}): ReadonlyMap<MachineId, MachineAccess> {
  const security = useWorkspaceSecurityContext(args.workspaceId);
  const storeUserId = useAtomValue(userAtom)?.id ?? null;
  const localMachineId = useAtomValue(localMachineIdAtom);
  const currentUserId = args.currentUserId === undefined ? storeUserId : args.currentUserId;

  return useMemo(() => {
    const next = new Map<MachineId, MachineAccess>();
    for (const [machineId, machine] of args.machines) {
      next.set(
        machineId,
        resolveMachineAccess({
          machineId,
          machineOwnerUserId: machine.ownerUserId,
          currentUserId,
          localMachineId,
          security,
          shareEvidence: {
            kind: 'visibility_row',
            access: args.accessByMachineId.get(machineId),
            requireRegistered: args.requireRegistered,
          },
          isWorkspaceAdmin: args.isWorkspaceAdmin,
        })
      );
    }
    return next;
  }, [
    args.accessByMachineId,
    args.isWorkspaceAdmin,
    args.machines,
    args.requireRegistered,
    currentUserId,
    localMachineId,
    security,
  ]);
}

/** Live-store authorization check shared by plaintext plugin project writers and command bindings. */
export function canManagePlaintextPluginMachine(args: {
  readonly store: Pick<ReturnType<typeof useStore>, 'get'>;
  readonly runtime: Pick<WorkspaceRuntime, 'workspaceId' | 'contentMode'> | null | undefined;
  readonly machineId: MachineId;
  readonly currentUserId: string | null | undefined;
}): boolean {
  const { store, runtime, machineId, currentUserId } = args;
  if (!runtime || !currentUserId) return false;
  if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return false;
  if (store.get(userAtom)?.id !== currentUserId) return false;
  const ownerUserId = store.get(getMachineMetaMapAtom).get(machineId)?.ownerUserId;
  return resolveMachineAccess({
    machineId,
    machineOwnerUserId: ownerUserId,
    currentUserId,
    security: workspaceSecurityContextFromRuntime(runtime),
    shareEvidence: { kind: 'meta_only' },
  }).canManageResources;
}
