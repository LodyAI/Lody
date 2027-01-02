import {
  getWorkspaceFlockDocId,
  projectConfigPrefix,
  projectPluginValues,
  type WorkspaceId,
} from '@lody/shared';
import { readStoredProjectPluginValues } from '@lody/shared/plugins/project-config';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import type { WorkspaceWriter } from '../providers/workspace-writer';
import type { E2eeMachineSharingView } from '@lody/platform';
export async function writeProjectConfig(input: {
  workspaceId: WorkspaceId;
  machine: string;
  project: string;
  manifest: PluginManifest;
  changes: Record<string, string | number | boolean | null>;
  writer: Pick<WorkspaceWriter, 'flockRowUpdate'>;
  check: () => void;
  readSharing?: () => Promise<E2eeMachineSharingView | undefined>;
}) {
  const { workspaceId, machine, project, manifest, changes, writer, check, readSharing } = input;
  check();
  if (readSharing) {
    const view = await readSharing();
    if (
      !view ||
      view.machineId !== machine ||
      view.removed ||
      view.unavailable ||
      (!view.canManage &&
        (!view.sharedWithTeam || !view.projects.includes(project) || view.deniedReason))
    )
      throw Error('Project configuration forbidden');
  }
  await writer.flockRowUpdate(
    getWorkspaceFlockDocId(workspaceId),
    [...projectConfigPrefix(machine, manifest.id), project],
    (current) => {
      check();
      const merged: Record<string, unknown> = {
        ...readStoredProjectPluginValues(manifest, current),
      };
      for (const [key, value] of Object.entries(changes)) {
        const field = Object.hasOwn(manifest.config ?? {}, key)
          ? manifest.config?.[key]
          : undefined;
        if (!field || field.scope !== 'project') {
          throw Error('Invalid project configuration field');
        }
        if (value === null) {
          delete merged[key];
        } else {
          merged[key] = value;
        }
      }
      return projectPluginValues(manifest, merged);
    }
  );
}
