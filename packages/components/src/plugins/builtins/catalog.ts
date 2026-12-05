import worktrees from './worktrees';
import { aquaManifest, aquaAssets } from './aqua';
import type { ClientCatalogInstallation } from '../client-host-provider';

export function builtinClientCatalog(
  workspaceId: string,
  machineId: string,
  registry: (entry: ClientCatalogInstallation) => ClientCatalogInstallation['registry']
): ClientCatalogInstallation[] {
  function builtin(
    manifest: ClientCatalogInstallation['dev']['manifest'],
    contributions: Pick<ClientCatalogInstallation, 'definition' | 'assets'>
  ): ClientCatalogInstallation {
    const entry: ClientCatalogInstallation = {
      ...contributions,
      workspaceId,
      machineId,
      sourceKey: 'workspace',
      pluginId: manifest.id,
      digest: `builtin:${manifest.id}:1`,
      enabled: true,
      dev: { workspaceId, machineId, manifest, owner: false },
      readProject: () => ({}),
      registry: (...args) => registry(entry)(...args),
    };
    return entry;
  }
  return [
    builtin({ id: 'worktrees', version: '0.1.0', title: 'Worktrees' }, { definition: worktrees }),
    builtin(aquaManifest, { assets: aquaAssets }),
  ];
}
