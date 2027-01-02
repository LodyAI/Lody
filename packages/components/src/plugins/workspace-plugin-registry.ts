import { clientStorage } from './client-storage';
import { createPluginAppearance } from './appearance';
import { pluginStorageScopeKey } from './identity';
import { createProductionSurfaces } from './surface-factory';

import { appendPluginSessionDraft, useWorkspaceNavigation } from './workspace-navigation';
import { usePluginCommandBindings } from '../commands/plugin-command-bindings';
import type { WorkspacePluginReads } from './workspace-client';
import { createPluginAssets } from './assets';
import type {
  ProjectRef,
  SessionRef,
  ClientPluginRegistry,
  ClientHostBindings,
  DraftItem,
  ReadonlyJsonPrimitive,
} from '@lody/plugin-sdk/client';
import type { ClientCatalogInstallation, WorkspaceClientPlugins } from './client-host-provider';
import {
  createPluginQueryBindings,
  type PluginCallPort,
  type PluginMutationCaller,
} from './query-bindings';

type Surfaces = Omit<
  ClientPluginRegistry,
  'signal' | 'config' | 'assets' | 'events' | 'themes' | 'styles'
>;
export type SurfaceFactory = (
  entry: ClientCatalogInstallation,
  signal: AbortSignal,
  queries: Pick<ClientHostBindings, 'useQuery' | 'useMutation'> &
    ReturnType<WorkspacePluginReads['bindings']> & {
      /** Imperative mutation caller: event handlers cannot reach React hooks. */
      mutate: PluginMutationCaller;
      storage: import('@lody/plugin-sdk').PluginStorage;
      port: PluginCallPort;
      resolveMachine: (machineId: string) => ClientCatalogInstallation;
      resolveMachineConfig?: (machineId: string) => ClientCatalogInstallation;
      appendToDraft?: (session: SessionRef, item: DraftItem) => void;
      useNavigation: () => ReturnType<typeof useWorkspaceNavigation>;
      useExecute: () => ReturnType<typeof usePluginCommandBindings>['execute'];
      useLodyCommand: ClientHostBindings['useLodyCommand'];
    },
  assets: ClientPluginRegistry['assets']
) => Surfaces;
export function routedPluginPort(
  workspaceId: string,
  resolveMachine: (id: string) => ClientCatalogInstallation
): PluginCallPort {
  return {
    async call(method, descriptor, ref, input, callSignal) {
      callSignal.throwIfAborted();
      if (ref.workspaceId !== workspaceId)
        throw Object.assign(Error('Workspace mismatch'), { code: 'forbidden' });
      const destination = resolveMachine(ref.machineId);
      if (!destination.machinePort)
        throw Object.assign(Error('Missing plugin port'), { code: 'not_found' });
      const data = await destination.machinePort.call(method, descriptor, ref, input, callSignal);
      if (resolveMachine(ref.machineId).digest !== destination.digest)
        throw Error('Target plugin changed');
      return data;
    },
  };
}
export function createWorkspacePluginRegistry(
  entry: ClientCatalogInstallation,
  reads: WorkspacePluginReads,
  owner: WorkspaceClientPlugins
): ClientCatalogInstallation['registry'] {
  return (files, signal, queries) => {
    const currentEntry = () => owner.findInstallation(entry.sourceKey, entry.pluginId) ?? entry;
    const activeRecord = currentEntry();
    const resolveMachine = (machineId: string, options?: { allowDisabled?: boolean }) => {
      signal.throwIfAborted();
      return owner.resolveMachine(entry.pluginId, machineId, options);
    };
    const port = routedPluginPort(entry.workspaceId, resolveMachine);
    const assets = createPluginAssets(activeRecord.dev.manifest.assets ?? [], files, signal);
    const readConfig = (project?: ProjectRef) => {
      const live = currentEntry();
      if (
        project &&
        (project.workspaceId !== live.workspaceId ||
          (!live.readProject && project.machineId !== live.dev.machineId))
      )
        throw Error('Invalid project configuration target');
      return Object.freeze(
        Object.fromEntries(
          Object.entries(live.dev.manifest.config ?? {}).flatMap(([key, f]) => {
            if (f.type === 'secret' || f.scope === 'machine' || (f.scope === 'project' && !project))
              return [];
            const value =
              (f.scope === 'project'
                ? (live.readProject?.(project!.machineId, project!.projectId) ??
                    live.projectValues?.[project!.projectId])?.[key]
                : live.sourceKey === 'workspace'
                  ? live.clientPreferences?.[key]
                  : (live.clientPreferences?.[key] ?? live.inspection?.preferences[key])) ??
              ('default' in f ? f.default : undefined);
            return value === undefined ? [] : [[key, value]];
          })
        )
      );
    };
    const hooks = createPluginQueryBindings(queries, port, {
      workspaceId: entry.workspaceId,
      signal,
      pluginId: entry.pluginId,
      sourceKey: entry.sourceKey,
      originMachineId: activeRecord.dev.machineId,
      getQueryClient: () => owner.getQueryClient(),
    });
    const surfaces = createProductionSurfaces(
      activeRecord,
      signal,
      {
        storage: clientStorage(
          owner.storageNamespace,
          pluginStorageScopeKey(entry.sourceKey, entry.pluginId),
          signal
        ),
        port,
        resolveMachine,
        resolveMachineConfig: (id) => resolveMachine(id, { allowDisabled: true }),
        appendToDraft: (session, item) =>
          appendPluginSessionDraft(entry.workspaceId, signal, owner, session, item),
        ...hooks,
        ...reads.bindings(
          signal,
          entry.pluginId,
          activeRecord.dev.manifest.permissions?.includes('unstable.rawState')
        ),
        useNavigation: () =>
          useWorkspaceNavigation(
            entry.workspaceId,
            activeRecord.dev.machineId,
            signal,
            entry.sourceKey,
            owner
          ),
        useExecute: () =>
          usePluginCommandBindings(
            entry.workspaceId,
            activeRecord.dev.machineId,
            signal,
            activeRecord.dev.manifest.permissions ?? [],
            resolveMachine,
            entry.pluginId,
            {
              sourceKey: entry.sourceKey,
              isActive: () =>
                owner.hasActiveInstallation(entry.sourceKey, entry.pluginId, entry.digest),
            }
          ).execute,
        useLodyCommand(target, command) {
          return usePluginCommandBindings(
            entry.workspaceId,
            activeRecord.dev.machineId,
            signal,
            activeRecord.dev.manifest.permissions ?? [],
            resolveMachine,
            entry.pluginId,
            {
              sourceKey: entry.sourceKey,
              isActive: () =>
                owner.hasActiveInstallation(entry.sourceKey, entry.pluginId, entry.digest),
            }
          ).useLodyCommand(target, command);
        },
      },
      assets
    );
    return {
      ...surfaces,
      ...createPluginAppearance(activeRecord, activeRecord.dev.manifest, files, signal),
      signal,
      assets,
      events: owner.store.events.subscribe(entry.workspaceId, signal, (e) =>
        owner.store.diagnostics.report(activeRecord, 'event_handler_failed', String(e))
      ),
      config: {
        get: <T extends Readonly<Record<string, ReadonlyJsonPrimitive>>>(project?: ProjectRef) =>
          readConfig(project) as T,
      },
    };
  };
}
