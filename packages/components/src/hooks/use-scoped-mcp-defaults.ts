import { useCallback, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  getEffectiveDefaultMcpIds,
  getMachineFlockMcpDefault,
  getServerNow,
  toggleMcpDefaultId,
  type MachineId,
  type MachineMeta,
  type McpDefaultSelection,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineFlockRowsByMachineIdsState } from '@/hooks/use-machine-flock-rows';
import { useWorkspaceMcpCatalogActions } from '@/hooks/use-workspace-mcp-catalog';
import { workspaceSecurityContextFromRuntime } from '@/lib/machine-access';
import {
  putMachineMcpDefault,
  resolveMachineMcpDefaultManagement,
  type MachineMcpDefaultAccess,
  type MachineMcpDefaultManagement,
} from '@/lib/workspace-catalog-write';

const MCP_DEFAULT_FAMILIES = ['mcpDefault'] as const;

export type MachineMcpDefaultState =
  | { readonly status: 'idle'; readonly retry: () => void }
  | { readonly status: 'loading'; readonly retry: () => void }
  | { readonly status: 'failed'; readonly retry: () => void }
  | {
      readonly status: 'ready';
      readonly preference: McpDefaultSelection | undefined;
      readonly retry: () => void;
    };

/**
 * Reads one machine's `mcpDefault` row from its Machine Flock with explicit
 * local-load readiness, so callers never mistake an unopened Machine Flock for
 * "inherits workspace defaults".
 */
export function useMachineMcpDefault(
  machineId: MachineId | string | null | undefined
): MachineMcpDefaultState {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const normalizedId = machineId?.trim() ? (machineId.trim() as MachineId) : null;
  const machineIds = useMemo(() => (normalizedId ? [normalizedId] : []), [normalizedId]);
  const [retryKey, setRetryKey] = useState(0);
  const retry = useCallback(() => setRetryKey((count) => count + 1), []);
  const { rowsByMachineId, localLoadedMachineIds, localFailedMachineIds } =
    useMachineFlockRowsByMachineIdsState(machineIds, {
      families: MCP_DEFAULT_FAMILIES,
      retryKey,
    });

  return useMemo<MachineMcpDefaultState>(() => {
    if (!normalizedId) return { status: 'idle', retry };
    if (!runtime) return { status: 'loading', retry };
    if (localFailedMachineIds.has(normalizedId)) return { status: 'failed', retry };
    if (!localLoadedMachineIds.has(normalizedId)) return { status: 'loading', retry };
    const rows = rowsByMachineId.get(normalizedId) ?? {};
    return { status: 'ready', preference: getMachineFlockMcpDefault(rows), retry };
  }, [localFailedMachineIds, localLoadedMachineIds, normalizedId, retry, rowsByMachineId, runtime]);
}

export type ScopedMcpDefaults = {
  readonly machine: MachineMeta | undefined;
  readonly status: 'loading' | 'failed' | 'ready';
  readonly management: MachineMcpDefaultManagement | { readonly kind: 'manage' };
  readonly canManage: boolean;
  readonly saving: boolean;
  readonly effectiveDefaultIds: readonly McpServerId[];
  readonly isDefaultEnabled: (id: McpServerId) => boolean;
  /** Updates default selection for `machineId` (or workspace fallback when `machineId === null`). */
  readonly setServerDefault: (server: WorkspaceMcpServerMeta, enabled: boolean) => Promise<void>;
  /** Writes a machine default list for a newly created or edited server without mutating workspace fallback. */
  readonly syncMachineDefaultForServer: (
    serverId: McpServerId,
    enabled: boolean,
    wasEnabled: boolean
  ) => Promise<void>;
};

/**
 * Owns reading, authorizing, and writing default MCP selections for either one
 * machine (`machineId !== null`) or the workspace fallback (`machineId === null`).
 *
 * Whole-list writes are serialized behind `saving` and refused while the target
 * machine's local Machine Flock has not finished loading, preventing rapid
 * toggles or cold reads from clobbering existing defaults.
 */
export function useScopedMcpDefaults(
  servers: readonly WorkspaceMcpServerMeta[],
  machineId: MachineId | null
): ScopedMcpDefaults {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { upsert } = useWorkspaceMcpCatalogActions();
  const user = useAtomValue(userAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const machines = useAtomValue(getMachineMetaMapAtom);
  const machine = machineId ? machines.get(machineId) : undefined;
  const machineDefault = useMachineMcpDefault(machineId);
  const [saving, setSaving] = useState(false);

  const security = workspaceSecurityContextFromRuntime(runtime);
  const access = useMemo<MachineMcpDefaultAccess | null>(
    () =>
      machineId
        ? {
            currentUserId: user?.id ?? null,
            machineOwnerUserId: machine?.ownerUserId ?? null,
            workspaceMode: security.mode,
            isLocalMachine: machineId === localMachineId,
          }
        : null,
    [localMachineId, machine?.ownerUserId, machineId, security.mode, user?.id]
  );

  const management = useMemo<MachineMcpDefaultManagement | { readonly kind: 'manage' }>(
    () =>
      machineId && access
        ? resolveMachineMcpDefaultManagement(
            { workspaceId: runtime?.workspaceId ?? null, machineId },
            access
          )
        : { kind: 'manage' },
    [access, machineId, runtime?.workspaceId]
  );

  const status: 'loading' | 'failed' | 'ready' =
    machineDefault.status === 'idle' ? 'ready' : machineDefault.status;
  const canManage = management.kind === 'manage';

  const effectiveDefaultIds = useMemo(
    () =>
      getEffectiveDefaultMcpIds(
        servers,
        machineDefault.status === 'ready' ? { machine: machineDefault.preference } : undefined
      ),
    [machineDefault, servers]
  );
  const effectiveDefaultIdSet = useMemo(() => new Set(effectiveDefaultIds), [effectiveDefaultIds]);

  const isDefaultEnabled = useCallback(
    (id: McpServerId) => effectiveDefaultIdSet.has(id),
    [effectiveDefaultIdSet]
  );

  const writeMachineIds = useCallback(
    async (nextIds: readonly McpServerId[]) => {
      if (!runtime || !machineId || !access || !canManage) return;
      if (status !== 'ready') {
        throw new Error('Machine default MCP settings are not loaded yet.');
      }
      await putMachineMcpDefault(
        runtime,
        { workspaceId: runtime.workspaceId, machineId },
        access,
        nextIds
      );
    },
    [access, canManage, machineId, runtime, status]
  );

  const setServerDefault = useCallback(
    async (server: WorkspaceMcpServerMeta, enabled: boolean) => {
      if (machineId && (!canManage || status !== 'ready')) return;
      setSaving(true);
      try {
        if (machineId) {
          await writeMachineIds(toggleMcpDefaultId(effectiveDefaultIds, server.id, enabled));
          return;
        }
        await upsert({
          ...server,
          enabledByDefault: enabled,
          updatedAt: getServerNow(),
        });
      } finally {
        setSaving(false);
      }
    },
    [canManage, effectiveDefaultIds, machineId, status, upsert, writeMachineIds]
  );

  const syncMachineDefaultForServer = useCallback(
    async (serverId: McpServerId, enabled: boolean, wasEnabled: boolean) => {
      if (!machineId || !canManage || enabled === wasEnabled) return;
      await writeMachineIds(toggleMcpDefaultId(effectiveDefaultIds, serverId, enabled));
    },
    [canManage, effectiveDefaultIds, machineId, writeMachineIds]
  );

  return {
    machine,
    status,
    management,
    canManage,
    saving,
    effectiveDefaultIds,
    isDefaultEnabled,
    setServerDefault,
    syncMachineDefaultForServer,
  };
}
