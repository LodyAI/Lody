import { getProjectBoundMachineId, type MachineId, type WorkspaceProject } from '@lody/shared';

export type ProjectGroupBucket<State, Row> = { states: State[]; sessions: Row[] };

/**
 * Where each multi-repository project sits among the sidebar's projects.
 *
 * A project that needs a machine (it holds a folder without a GitHub remote)
 * sits under that machine with its folders, when the sidebar lists that
 * machine. Every other project runs wherever a copy is, so it sits with the
 * GitHub repositories, as do the conversations of a deleted project, which
 * no longer name a machine. There it is listed only while it has
 * conversations, like a repository.
 */
export function placeProjectGroups<
  State extends { projectId: string },
  Row extends { projectGroup?: { id: string } | null },
>(input: {
  projects: readonly Pick<WorkspaceProject, 'id' | 'members'>[];
  states: readonly State[];
  sessions: readonly Row[];
  listedMachineIds: ReadonlySet<MachineId>;
}): {
  byMachine: Map<MachineId, ProjectGroupBucket<State, Row>>;
  anywhere: ProjectGroupBucket<State, Row>;
} {
  const machineOf = new Map<string, MachineId>();
  for (const project of input.projects) {
    const bound = getProjectBoundMachineId(project.members);
    if (bound && bound !== 'conflict' && input.listedMachineIds.has(bound)) {
      machineOf.set(project.id, bound);
    }
  }
  const byMachine = new Map<MachineId, ProjectGroupBucket<State, Row>>();
  const anywhere: ProjectGroupBucket<State, Row> = { states: [], sessions: [] };
  const bucketOf = (projectId: string | undefined) => {
    const machineId = projectId ? machineOf.get(projectId) : undefined;
    if (!machineId) return anywhere;
    let bucket = byMachine.get(machineId);
    if (!bucket) {
      bucket = { states: [], sessions: [] };
      byMachine.set(machineId, bucket);
    }
    return bucket;
  };
  for (const state of input.states) bucketOf(state.projectId).states.push(state);
  for (const session of input.sessions) bucketOf(session.projectGroup?.id).sessions.push(session);
  // Beside the GitHub repositories a project is listed while it has
  // conversations, as a repository is: archiving them all hides it and
  // restoring one brings it back. Under a machine it stays, as its folders do.
  const active = new Set(anywhere.sessions.map((session) => session.projectGroup?.id));
  anywhere.states = anywhere.states.filter((state) => active.has(state.projectId));
  return { byMachine, anywhere };
}

/**
 * The machine sections the Project view lists. When `machineIds` is set, only
 * those machine sections remain. With `hideEmptyProjects` on, a project is
 * listed only while it has Session rows after pinned-tree separation and
 * opener placement, and a machine section stays only while it still lists a
 * project or holds a multi-repository project with conversations. With it off,
 * every registered project of each matching section is listed, empty or not.
 */
export function selectVisibleLocalProjectSections<
  Section extends { machineId?: MachineId | null; projects: readonly { id: string }[] },
>(input: {
  sections: readonly Section[];
  hideEmptyProjects: boolean;
  machineIds?: ReadonlySet<string> | null;
  sessionCountOf: (machineId: MachineId | null | undefined, projectId: string) => number;
  projectGroupSessionCountOf: (machineId: MachineId) => number;
}): Section[] {
  const machineFilter = input.machineIds ?? null;
  const scopedSections = machineFilter
    ? input.sections.filter(
        (section) => Boolean(section.machineId) && machineFilter.has(section.machineId!)
      )
    : [...input.sections];
  if (!input.hideEmptyProjects) return scopedSections;
  return scopedSections
    .map((section) => ({
      ...section,
      projects: section.projects.filter(
        (project) => input.sessionCountOf(section.machineId, project.id) > 0
      ),
    }))
    .filter((section) => {
      if (section.projects.length > 0) return true;
      const machineId = section.machineId;
      return machineId ? input.projectGroupSessionCountOf(machineId) > 0 : false;
    });
}
