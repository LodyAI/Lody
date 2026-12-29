import type { MachineId } from '@lody/shared';
import {
  getLocalProjectVisibilityKey,
  isLocalProjectSession,
  type SessionMachineRecord,
} from '@lody/shared/session-visibility';
import type { MachineVisibilityAccess } from './visible-machine-index';
import type { LocalProjectVisibilityAccess } from './visible-local-project-index';

export * from '@lody/shared/session-visibility';

/**
 * The sidebar's task filter: My Tasks, All Tasks (`team` with no people), or
 * the tasks owned by the chosen people (`team` with `memberIds`). Ownership is
 * the Session's current, transferable `userId`.
 */
export type TaskOwnerSelection = {
  scope: 'my' | 'team';
  memberIds: readonly string[];
};

/** Owners the selection admits; `null` admits every owner. */
export function resolveTaskOwnerFilter(
  selection: TaskOwnerSelection,
  currentUserId: string | null | undefined,
  workspaceMemberIds: readonly string[]
): ReadonlySet<string> | null {
  if (selection.scope === 'my') return new Set(currentUserId ? [currentUserId] : []);
  // People who left drop out; an unloaded directory keeps the choice as stored.
  const known = workspaceMemberIds.length > 0 ? new Set(workspaceMemberIds) : null;
  const chosen = selection.memberIds.filter((id) => !known || known.has(id));
  return chosen.length > 0 ? new Set(chosen) : null;
}

export function isSessionInTaskOwnerFilter(
  session: SessionMachineRecord,
  filter: ReadonlySet<string> | null
): boolean {
  return filter === null || (!!session.userId && filter.has(session.userId));
}

/**
 * Ticks or unticks one person. Only yourself folds to My Tasks and nobody
 * folds to All Tasks, so the two presets stay the one spelling of each.
 */
export function toggleTaskOwnerSelection(
  selection: TaskOwnerSelection,
  userId: string,
  currentUserId: string | null | undefined
): TaskOwnerSelection {
  const current =
    selection.scope === 'my' ? (currentUserId ? [currentUserId] : []) : selection.memberIds;
  const next = current.includes(userId)
    ? current.filter((id) => id !== userId)
    : [...current, userId];
  if (next.length === 0) return { scope: 'team', memberIds: [] };
  if (next.length === 1 && next[0] === currentUserId) return { scope: 'my', memberIds: [] };
  return { scope: 'team', memberIds: next };
}

/** Machines the selection admits; `null` admits every machine. */
export function resolveTaskMachineFilter(
  selectedMachineIds: readonly string[],
  knownMachineIds: readonly string[]
): ReadonlySet<string> | null {
  if (selectedMachineIds.length === 0) return null;
  // Machines that disappeared drop out; an unloaded catalog keeps the choice as stored.
  const known = knownMachineIds.length > 0 ? new Set(knownMachineIds) : null;
  const chosen = selectedMachineIds.filter((id) => !known || known.has(id));
  return chosen.length > 0 ? new Set(chosen) : null;
}

export function isSessionInTaskMachineFilter(
  session: Pick<SessionMachineRecord, 'machineId'>,
  filter: ReadonlySet<string> | null
): boolean {
  return filter === null || (!!session.machineId && filter.has(session.machineId));
}

export function toggleTaskMachineSelection(
  selectedMachineIds: readonly string[],
  machineId: string
): string[] {
  return selectedMachineIds.includes(machineId)
    ? selectedMachineIds.filter((id) => id !== machineId)
    : [...selectedMachineIds, machineId];
}

export type SidebarMachineCandidate = {
  machineId: string;
  name: string;
  online: boolean;
  isCurrentMachine?: boolean;
};

/**
 * Selects machines for the sidebar Machine filter: every online machine plus
 * offline machines that still have visible sessions. Online machines come
 * first (this device first when present), followed by offline machines with
 * sessions, sorted by display name.
 */
export function selectSidebarFilterMachines(input: {
  machines: ReadonlyMap<string, { name?: string | null }>;
  onlineMachineIds: ReadonlySet<string>;
  sessions: readonly Pick<SessionMachineRecord, 'machineId'>[];
  localMachineId?: string | null;
}): SidebarMachineCandidate[] {
  const sessionMachineIds = new Set<string>();
  for (const session of input.sessions) {
    if (session.machineId) sessionMachineIds.add(session.machineId);
  }

  const candidates: SidebarMachineCandidate[] = [];
  const seen = new Set<string>();

  for (const [machineId, meta] of input.machines) {
    const online = input.onlineMachineIds.has(machineId);
    if (!online && !sessionMachineIds.has(machineId)) continue;
    seen.add(machineId);
    const trimmedName = meta.name?.trim();
    candidates.push({
      machineId,
      name: trimmedName || machineId,
      online,
      isCurrentMachine: Boolean(input.localMachineId && machineId === input.localMachineId),
    });
  }

  for (const machineId of sessionMachineIds) {
    if (seen.has(machineId)) continue;
    const online = input.onlineMachineIds.has(machineId);
    candidates.push({
      machineId,
      name: machineId,
      online,
      isCurrentMachine: Boolean(input.localMachineId && machineId === input.localMachineId),
    });
  }

  return candidates.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.online && a.isCurrentMachine !== b.isCurrentMachine) {
      return a.isCurrentMachine ? -1 : 1;
    }
    return a.name.localeCompare(b.name) || a.machineId.localeCompare(b.machineId);
  });
}

/** Assignment may use existing access only; it never changes sharing. */
export function getSessionOwnerAccessReason(
  session: SessionMachineRecord,
  candidateUserId: string,
  machines: ReadonlyMap<MachineId, MachineVisibilityAccess>,
  projects: ReadonlyMap<string, LocalProjectVisibilityAccess>,
  openLocalProjectMachineIds?: ReadonlySet<MachineId>
): 'machineUnavailable' | 'machineNotShared' | 'projectNotShared' | null {
  const machine = machines.get(session.machineId as MachineId);
  if (!machine) return 'machineUnavailable';
  if (machine.ownerUserId === candidateUserId) return null;
  if (!machine.sharedWithTeam) return 'machineNotShared';
  if (
    isLocalProjectSession(session) &&
    !openLocalProjectMachineIds?.has(session.machineId as MachineId)
  ) {
    const project = projects.get(
      getLocalProjectVisibilityKey(session.machineId!, session.project.localProjectId)
    );
    if (!project?.sharedWithTeam) return 'projectNotShared';
  }
  return null;
}
