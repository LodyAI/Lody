import {
  ACP_CAPABILITY_ROW_FAMILIES,
  getMachineFlockAcpCapabilities,
  getMachineFlockRateLimits,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  getMachineFlockDocId,
  getWorkspaceFlockDocId,
  isMachineDocRoomId,
  listWorkspaceAgentRoles,
  readMachineFlockRowsFromFlock,
  readWorkspaceFlockRowsFromFlock,
  type MachineId,
  type MachineMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  listAliveDocMetas,
  syncWorkspaceMetaForRead,
  withMachineRpcClient,
  WorkspaceSyncUnavailableError,
  type AuthContext,
} from './command-runtime';
import type { LoroDocumentManager } from './loro/doc';
import { readSessionMachineAccess, type DelegatedSessionRequester } from '@/commands/session';
import { listMergedAgentConfigs } from './agent-config-machine-flock';
import { openMachineAgentRows } from './machine-agent-rows';
import { readMachineLocalProjects } from './local-project-meta';
import { listWorkspaceGitHubRepositoriesForCliToken } from './workspace';
import { listWorkspaceMcpCatalog } from './workspace-mcp-store';
import { ResourceDiscovery } from './resource-discovery';
import type { TurnMentionLookup } from '@/mcp/entity-selector';
import { getCliPlatformKind } from './cli-platform';
import { getDaemonWorkspace, getSessionCommandEnvironment } from './session-command-environment';

const MACHINE_RESOURCES_TIMEOUT_MS = 5_000;

export async function createResourceDiscovery(args: {
  manager: LoroDocumentManager;
  auth: AuthContext;
  workspaceId: WorkspaceId;
  delegatedRequester?: DelegatedSessionRequester;
  selectedMcpServerIds?: readonly string[];
  turnMentions?: TurnMentionLookup;
  offline?: boolean;
  requireFreshCatalogs?: boolean;
  initialCatalogWaitMs?: number;
}): Promise<ResourceDiscovery> {
  const { manager, auth, workspaceId } = args;
  // The daemon owns ongoing synchronization. Discovery reads its current replica
  // without making catalog availability depend on another remote catch-up.
  const isDaemon = getDaemonWorkspace()?.manager === manager;
  const shouldSync = args.offline !== true && (!isDaemon || args.requireFreshCatalogs === true);
  if (args.requireFreshCatalogs) {
    try {
      await manager.syncMetaOrThrow({
        reason: 'resource.discovery',
        requireRemoteConfirmation: true,
      });
    } catch (cause) {
      throw new WorkspaceSyncUnavailableError({
        message: 'Workspace metadata synchronization is unavailable; retry the request.',
        cause,
      });
    }
  } else if (shouldSync) {
    await syncWorkspaceMetaForRead(manager, 'resource.discovery');
  }
  const synced = new Set<string>();
  const baselines = new Map<string | undefined, boolean>();
  const machineBaselines = new Map<MachineId, boolean>();
  const localMachineFlockId = getMachineFlockDocId(workspaceId, auth.machineId);
  const deadline = performance.now() + (args.offline ? 0 : (args.initialCatalogWaitMs ?? 1_000));
  const hasPersistedCatalog = (id: string | undefined): boolean => {
    try {
      return manager.hasPersistedCatalogRemoteState(id);
    } catch {
      return false;
    }
  };
  async function baseline(id: string | undefined) {
    if (!isDaemon || shouldSync || baselines.has(id)) return;
    // This daemon is authoritative for its own Machine Flock; never block on cloud catch-up.
    if (id === localMachineFlockId || (await manager.catalogBaselineReady(id, 0))) {
      baselines.set(id, true);
      return;
    }
    const persisted = hasPersistedCatalog(id);
    const remaining = Math.max(0, deadline - performance.now());
    // Local-first: still wait briefly for fresh remote updates, but cap persisted flocks so one
    // slow remote room cannot starve cold reads, and fall back to persisted local state as ready.
    const waitMs = persisted ? Math.min(250, remaining) : remaining;
    const ready = await manager.catalogBaselineReady(id, waitMs);
    baselines.set(id, ready || persisted);
  }
  async function sync(id: string) {
    // First-baseline waits share one request budget. Timeout keeps the daemon
    // reader alive and this request unconfirmed, even if later reads catch up.
    if (isDaemon && !shouldSync) {
      await manager.holdCatalogFlockDoc(id);
      await baseline(id);
    }
    if (shouldSync && !synced.has(id)) {
      try {
        await manager.syncFlockDocOrThrow(id, {
          reason: 'resource.discovery',
          requireRemoteConfirmation: args.requireFreshCatalogs === true,
        });
      } catch (cause) {
        if (!args.requireFreshCatalogs) throw cause;
        throw new WorkspaceSyncUnavailableError({
          message: 'Target catalog synchronization is unavailable; retry the request.',
          cause,
        });
      }
      synced.add(id);
    }
  }
  async function readMachineFlockRows(machineId: MachineId) {
    const id = getMachineFlockDocId(workspaceId, machineId);
    await sync(id);
    const handle = await manager.repo.openFlockDoc(id);
    return readMachineFlockRowsFromFlock(handle.flock);
  }
  return new ResourceDiscovery({
    workspaceId,
    userId: args.delegatedRequester?.userId ?? auth.userId,
    selectedMcpServerIds: args.selectedMcpServerIds,
    turnMentions: args.turnMentions,
    machines: async () => {
      await baseline(undefined);
      return (await listAliveDocMetas<MachineMeta>(manager, isMachineDocRoomId)).map(
        (row) => row.meta
      );
    },
    catalogReadiness: () => ({
      metadata: baselines.get(undefined) !== false,
      workspace: baselines.get(getWorkspaceFlockDocId(workspaceId)) !== false,
      machines: machineBaselines,
    }),
    machinePresence: async () =>
      getSessionCommandEnvironment()
        ? { online: new Set([auth.machineId]), synced: true }
        : args.offline
          ? { online: new Set(), synced: false }
          : manager.getMachinePresenceView(),
    canAccess: async (machineId, localProjectId) =>
      (
        await readSessionMachineAccess({
          auth,
          workspaceId,
          machineId,
          delegatedRequester: args.delegatedRequester,
          localProjectId,
        })
      ).allowed,
    configs: async (machineId) => {
      await sync(getMachineFlockDocId(workspaceId, machineId));
      machineBaselines.set(
        machineId,
        baselines.get(getMachineFlockDocId(workspaceId, machineId)) !== false
      );
      return [
        ...(await listMergedAgentConfigs(manager.repo, workspaceId, [machineId])).filter(
          (config) => config.machineId === machineId
        ),
        ...(!args.delegatedRequester && machineId === auth.machineId
          ? await manager.workflowProviders(machineId)
          : []),
      ];
    },
    capabilities: async (machineId: MachineId) => {
      await sync(getMachineFlockDocId(workspaceId, machineId));
      const { flock } = await openMachineAgentRows(manager.repo, workspaceId, machineId);
      const rows = readMachineFlockRowsFromFlock(flock, { families: ACP_CAPABILITY_ROW_FAMILIES });
      machineBaselines.set(
        machineId,
        baselines.get(getMachineFlockDocId(workspaceId, machineId)) !== false
      );
      return getMachineFlockAcpCapabilities(rows);
    },
    rateLimits: async (machineId: MachineId) =>
      getMachineFlockRateLimits(await readMachineFlockRows(machineId)),
    machineResources: async (machine: MachineMeta) => {
      const response = await withMachineRpcClient(
        { auth, workspaceId, machineId: machine.id },
        async (client) =>
          await client.requestMachineStatus({
            timeoutMs: MACHINE_RESOURCES_TIMEOUT_MS,
            // Older daemons reject unknown params, so only capable ones get the flag.
            ...(machineSupportsProtocolCapability(
              machine,
              MACHINE_PROTOCOL_CAPABILITIES.machineDiskStatus
            )
              ? { includeDisk: true }
              : {}),
          })
      );
      if (!response?.success) return undefined;
      return {
        ...(response.resources
          ? {
              memory: {
                totalGB: response.resources.totalMemoryGB,
                freeGB: response.resources.freeMemoryGB,
              },
              cpuUsagePercent: response.resources.cpuUsagePercent,
            }
          : {}),
        ...(response.disk ? { disk: response.disk } : {}),
      };
    },
    projects: async (machineId) => {
      await sync(getMachineFlockDocId(workspaceId, machineId));
      machineBaselines.set(
        machineId,
        baselines.get(getMachineFlockDocId(workspaceId, machineId)) !== false
      );
      return Object.values(await readMachineLocalProjects(manager.repo, workspaceId, machineId));
    },
    roles: async () => {
      const id = getWorkspaceFlockDocId(workspaceId);
      await sync(id);
      const handle = await manager.repo.openFlockDoc(id);
      return [
        ...listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(handle.flock)),
        ...(!args.delegatedRequester ? await manager.workflowAgentRoles(auth.machineId) : []),
      ];
    },
    mcpServers: async () => {
      await sync(getWorkspaceFlockDocId(workspaceId));
      return [
        ...(await listWorkspaceMcpCatalog(manager.repo, workspaceId)),
        ...(!args.delegatedRequester
          ? (await manager.pluginWorkflows()).flatMap((g) =>
              [...g.mcpServers.values()].map((s) => ({
                id: s.id as import('@lody/shared').McpServerId,
                name: s.title,
                description: s.description,
                transport: s.transport,
                createdAt: 0,
                updatedAt: 0,
              }))
            )
          : []),
      ];
    },
    repositories: async () => {
      if (getCliPlatformKind() === 'local') return [];
      if (args.offline)
        throw new Error(
          'GitHub repository discovery requires an online query; use --kind local with --offline.'
        );
      return listWorkspaceGitHubRepositoriesForCliToken({
        token: auth.token,
        workspaceId,
        requesterUserId: args.delegatedRequester?.userId ?? auth.userId,
        enabledOnly: true,
      });
    },
  });
}
