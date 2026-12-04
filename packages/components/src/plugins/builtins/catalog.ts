import worktrees from './worktrees';
import type { ClientCatalogInstallation } from '../client-host-provider';

export function builtinClientCatalog(
  workspaceId: string,
  machineId: string,
  registry: (entry: ClientCatalogInstallation) => ClientCatalogInstallation['registry']
): ClientCatalogInstallation[] {
  const manifest = { id: 'worktrees', version: '0.1.0', title: 'Worktrees' };
  const entry: ClientCatalogInstallation = {
    workspaceId,
    machineId,
    sourceKey: 'workspace',
    pluginId: manifest.id,
    digest: 'builtin:worktrees:1',
    definition: worktrees,
    enabled: true,
    dev: { workspaceId, machineId, manifest, owner: false },
    readProject: () => ({}),
    registry: (...args) => registry(entry)(...args),
  };
  return [entry];
}
