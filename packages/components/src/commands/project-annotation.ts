import {
  applyMachineFlockRowEvents,
  getMachineFlockDocId,
  getMachineFlockLocalProjects,
  machineFlockKeys,
  type LocalProjectId,
  type MachineId,
} from '@lody/shared';
import { writePluginAnnotation } from '@lody/shared/plugins/annotations';
import type { WorkspaceRuntime } from '../atoms/runtime';

export async function writeProjectAnnotation(
  runtime: Pick<WorkspaceRuntime, 'workspaceId'> & {
    writer: Pick<WorkspaceRuntime['writer'], 'flockRowUpdate'>;
  },
  machineId: MachineId,
  projectId: LocalProjectId,
  pluginId: string,
  input: unknown,
  check: () => void
): Promise<void> {
  const key = machineFlockKeys.localProject(projectId);
  const changed = await runtime.writer.flockRowUpdate(
    getMachineFlockDocId(runtime.workspaceId, machineId),
    key,
    (current) => {
      check();
      const project = getMachineFlockLocalProjects(
        applyMachineFlockRowEvents({}, [{ key, value: current }])
      )[projectId];
      if (!project) throw Error('Project unavailable');
      return {
        ...project,
        annotations: writePluginAnnotation(project.annotations, pluginId, input),
      };
    }
  );
  if (!changed) throw Error('Project unavailable');
}
