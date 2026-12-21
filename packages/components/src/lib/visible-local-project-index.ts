import type { LocalProjectId, LocalProjectMeta, MachineId, MachineViewMeta } from '@lody/shared';
import { resolveMachineAccess, type WorkspaceSecurityContext } from './machine-access';
import type { MachineVisibilityAccess } from './visible-machine-index';
import { getLocalProjectVisibilityKey } from '@lody/shared/session-visibility';

export type { MachineVisibilityAccess };

export type LocalProjectVisibilityAccess = {
  machineId: string;
  localProjectId: string;
  ownerUserId: string;
  sharedWithTeam: boolean;
  updatedAt: number;
};

export type VisibleLocalProjectEntry = {
  key: string;
  machineId: MachineId;
  machine: MachineViewMeta;
  project: LocalProjectMeta;
  /** False for the owner-only compatibility row synthesized before this machine
      has a durable `workspaceMachines` record in Convex. */
  isMachineRegistered: boolean;
};

type BuildArgs = {
  includeMemberOnly?: boolean;
  rawMachines: Map<MachineId, MachineViewMeta>;
  machineAccessByMachineId: ReadonlyMap<MachineId, MachineVisibilityAccess>;
  convexAccessRows: ReadonlyArray<LocalProjectVisibilityAccess>;
  currentUserId: string | null;
  security?: WorkspaceSecurityContext;
  isLoading: boolean;
};

export type VisibleLocalProjectIndex = {
  projects: Map<string, VisibleLocalProjectEntry>;
  registeredProjects: Map<string, VisibleLocalProjectEntry>;
  accessByProjectKey: Map<string, LocalProjectVisibilityAccess>;
  accessByMachineId: ReadonlyMap<MachineId, MachineVisibilityAccess>;
  isLoading: boolean;
};

export { getLocalProjectVisibilityKey };

function selectAccessRow(
  current: LocalProjectVisibilityAccess | undefined,
  next: LocalProjectVisibilityAccess
): LocalProjectVisibilityAccess {
  if (!current) return next;
  return next.updatedAt > current.updatedAt ? next : current;
}

export function buildVisibleLocalProjectIndex({
  rawMachines,
  machineAccessByMachineId,
  convexAccessRows,
  currentUserId,
  security = { mode: 'unverified' },
  isLoading,
  includeMemberOnly = false,
}: BuildArgs): VisibleLocalProjectIndex {
  const accessByProjectKey = new Map<string, LocalProjectVisibilityAccess>();

  for (const row of convexAccessRows) {
    const key = getLocalProjectVisibilityKey(row.machineId, row.localProjectId);
    accessByProjectKey.set(key, selectAccessRow(accessByProjectKey.get(key), row));
  }

  if (currentUserId) {
    for (const [machineId, machine] of rawMachines) {
      const machineAccess = machineAccessByMachineId.get(machineId);
      const resolvedAccess = resolveMachineAccess({
        machineId,
        machineOwnerUserId: machine.ownerUserId,
        currentUserId,
        security,
        shareEvidence: {
          kind: 'visibility_row',
          access: machineAccess,
          requireRegistered: true,
        },
      });
      const isOwnMachine = resolvedAccess.kind === 'own_personal';
      const isSharedCloudMachine = resolvedAccess.kind === 'workspace_cloud_shared';
      if (!isOwnMachine && !isSharedCloudMachine) continue;
      const localProjects = machine.localProjects;
      if (!localProjects) continue;
      for (const [localProjectId, project] of Object.entries(localProjects)) {
        const resolvedProjectId = (
          typeof project?.id === 'string' && project.id.trim() ? project.id : localProjectId
        ) as LocalProjectId;
        const key = getLocalProjectVisibilityKey(machineId, resolvedProjectId);
        if (isSharedCloudMachine) {
          const existing = accessByProjectKey.get(key);
          if (!existing || !existing.sharedWithTeam) {
            accessByProjectKey.set(key, {
              machineId,
              localProjectId: resolvedProjectId,
              ownerUserId: machineAccess!.ownerUserId,
              sharedWithTeam: true,
              updatedAt: Math.max(existing?.updatedAt ?? 0, machineAccess!.updatedAt),
            });
          }
          continue;
        }
        if (accessByProjectKey.has(key)) continue;
        accessByProjectKey.set(key, {
          machineId,
          localProjectId: resolvedProjectId,
          ownerUserId: currentUserId,
          sharedWithTeam: false,
          updatedAt: 0,
        });
      }
    }
  }

  const projects = new Map<string, VisibleLocalProjectEntry>();
  for (const [key, access] of accessByProjectKey) {
    const machineId = access.machineId as MachineId;
    const localProjectId = access.localProjectId as LocalProjectId;
    const machine = rawMachines.get(machineId);
    const machineAccess = machineAccessByMachineId.get(machineId);
    const project = machine?.localProjects?.[localProjectId];
    if (!machine || !project) continue;
    // Legacy machine metadata bypasses Flock's local-project validation. Keep
    // incomplete rows out of display/launch indexes without deleting their access
    // or source data; a later complete snapshot makes the project visible again.
    if (
      typeof project.name !== 'string' ||
      !project.name.trim() ||
      typeof project.rootPath !== 'string' ||
      !project.rootPath.trim()
    ) {
      continue;
    }
    projects.set(key, {
      key,
      machineId,
      machine:
        machineAccess && machineAccess.ownerUserId !== machine.ownerUserId
          ? { ...machine, ownerUserId: machineAccess.ownerUserId }
          : machine,
      project,
      isMachineRegistered: (machineAccess?.updatedAt ?? 0) > 0,
    });
  }

  return {
    registeredProjects: projects,
    projects: includeMemberOnly
      ? projects
      : new Map([...projects].filter(([, entry]) => entry.project.standaloneVisible !== false)),
    accessByProjectKey,
    accessByMachineId: machineAccessByMachineId,
    isLoading,
  };
}
