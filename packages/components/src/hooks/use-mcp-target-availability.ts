import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import {
  getMachineFlockMcpReadiness,
  getServerNow,
  type MachineFlockRowFamily,
  type MachineId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { deriveMcpAvailability, type McpAvailability } from '@/components/settings/mcp-row-state';
import { resolveMachineAccess, workspaceSecurityContextFromRuntime } from '@/lib/machine-access';
import { useMachineFlockRowsByMachineIds } from './use-machine-flock-rows';
import { useMachineOnlineStatus } from './use-machine-online-status';

const READINESS: readonly MachineFlockRowFamily[] = ['mcpReadiness'];
const NO_MACHINES: readonly MachineId[] = [];
const MINUTE_MS = 60_000;

export type McpTargetAvailability = {
  machineId: MachineId;
  machineName: string;
  /** Whether the machine is not the one this window's daemon runs on. */
  remote: boolean;
  /** Per catalog entry; an entry without a connection has no state. */
  availability: ReadonlyMap<string, McpAvailability>;
};

/**
 * What the execution machine itself last observed of each workspace MCP entry,
 * from its own Machine Flock. Only a machine whose credential vault belongs to
 * the viewer is read: another account's sign-in is never claimed for them.
 * The observation is matched to the entry's current connection, presence
 * decides offline, and a change of machine replaces the whole answer.
 */
export function useMcpTargetAvailability(
  servers: readonly WorkspaceMcpServerMeta[],
  machineId: string | null | undefined
): McpTargetAvailability | undefined {
  const id = (machineId?.trim() || undefined) as MachineId | undefined;
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(id));
  const online = useMachineOnlineStatus(id);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const userId = useAtomValue(userAtom)?.id;
  const owns = Boolean(
    machine &&
    resolveMachineAccess({
      machineId: machine.id,
      machineOwnerUserId: machine.ownerUserId,
      currentUserId: userId,
      localMachineId,
      security: workspaceSecurityContextFromRuntime(runtime),
      shareEvidence: { kind: 'meta_only' },
    }).canManageResources
  );
  const machineIds = useMemo(() => (owns && id ? [id] : NO_MACHINES), [id, owns]);
  const rows = useMachineFlockRowsByMachineIds(machineIds, { families: READINESS });
  const machineRows = id ? rows.get(id) : undefined;
  const minute = Math.floor(getServerNow() / MINUTE_MS);
  return useMemo(() => {
    if (!id || !machine) return undefined;
    const now = minute * MINUTE_MS;
    const availability = new Map<string, McpAvailability>();
    for (const server of servers) {
      if (!server.connection) continue;
      const observed = machineRows ? getMachineFlockMcpReadiness(machineRows, server) : undefined;
      availability.set(
        server.id,
        deriveMcpAvailability({
          online,
          viewerOwnsMachine: owns,
          machine,
          ...(observed ? { observed } : {}),
          now,
        })
      );
    }
    return {
      machineId: id,
      machineName: machine.name || id,
      remote: id !== localMachineId,
      availability,
    };
  }, [id, localMachineId, machine, machineRows, minute, online, owns, servers]);
}
