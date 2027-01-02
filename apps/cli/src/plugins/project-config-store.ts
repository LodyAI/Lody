import {
  getWorkspaceFlockDocId,
  projectConfigPrefix,
  projectPluginValues,
  type ProjectPluginValues,
  type WorkspaceId,
} from '@lody/shared';
import { readStoredProjectPluginValues } from '@lody/shared/plugins/project-config';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import type { LoroDocumentManager } from '../lib/loro/doc';

export type ProjectConfigStore = {
  update(
    manifest: PluginManifest,
    project: string,
    changes?: Record<string, string | number | boolean | null>,
    check?: () => void
  ): Promise<ProjectPluginValues>;
}['update'];

export function projectConfigStore(
  manager: () =>
    | (Pick<LoroDocumentManager, 'syncFlockDocOrThrow'> & {
        repo: Pick<LoroDocumentManager['repo'], 'openFlockDoc' | 'flush'>;
      })
    | undefined,
  workspace: WorkspaceId,
  machine: string
): ProjectConfigStore {
  return async (
    manifest: PluginManifest,
    project: string,
    changes?: Record<string, string | number | boolean | null>,
    check?: () => void
  ) => {
    if (!changes && !Object.values(manifest.config ?? {}).some((f) => f.scope === 'project'))
      return {};
    const m = manager();
    if (!m) throw Error('Workspace configuration unavailable');
    const id = getWorkspaceFlockDocId(workspace);
    await m.syncFlockDocOrThrow(id, { timeoutMs: 10000, reason: 'plugin-project-config' });
    const handle = await m.repo.openFlockDoc(id);
    const { flock } = handle;
    const key = [...projectConfigPrefix(machine, manifest.id), project];
    const existing = Array.from(flock.scan({ prefix: key })).find(
      (r) => r.key.length === key.length
    )?.value;
    const stored = readStoredProjectPluginValues(manifest, existing);
    if (!changes) return stored;
    const merged: Record<string, unknown> = { ...stored };
    for (const [k, v] of Object.entries(changes)) {
      const field = Object.hasOwn(manifest.config ?? {}, k) ? manifest.config?.[k] : undefined;
      if (!field || field.scope !== 'project') {
        throw Error('Invalid project configuration field');
      }
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    const values = projectPluginValues(manifest, merged);
    check?.();
    flock.set(key, values);
    flock.commit();
    await m.repo.flush();
    return values;
  };
}
