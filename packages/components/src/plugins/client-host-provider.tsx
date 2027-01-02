import { useAtomValue } from 'jotai';
import { internalExtensionsFeatureEnabledAtom } from '../atoms/settings';
import { projectPluginValues, type WorkspaceFlockScanRow } from '@lody/shared';
import { PluginSecretEditorProvider } from './settings-fields';
import { clientDiagnostics } from './client-diagnostics';
import { commands } from '../lib/commands/registry';
import { clientPluginEvents } from './client-events';
import type { WorkspaceRef } from '@lody/plugin-sdk';
import { PluginCatalogSubscriber } from './catalog-subscriber';
import { setBuiltinClientPluginEnabled } from './builtins/catalog';
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { ClientPluginHost, type ClientInstallation } from './client-host';
import { PluginFileIcons } from './shell-surfaces';
import { pluginSafeMode } from './safe-mode';
interface InternalExtensionTarget {
  workspaceId: string;
  machineId: string;
  manifest: import('@lody/shared/plugins/manifest-schema').PluginManifest;
  owner: boolean;
}

import type { PluginInspection, InspectorAction } from '../components/settings/plugin-inspector';

export interface ClientCatalogInstallation extends ClientInstallation {
  readProject?: (
    machine: string,
    project: string
  ) => Record<string, string | number | boolean> | undefined;
  projectValues?: PluginInspection['projectValues'];
  invalidations?: number;
  machinePort?: import('./query-bindings').PluginCallPort;
  configureProject?: (
    machineId: string,
    projectId: string,
    changes: Record<string, string | number | boolean>
  ) => Promise<void>;
  configureClient?: (changes: Record<string, string | number | boolean>) => Promise<void>;
  workflowPrompts?: Readonly<Record<string, string>>;
  declaredGrant?: Omit<
    import('@lody/shared/plugins/machine-rpc').DeclaredWorkflowGrant,
    'signature'
  >;
  workflowBinding?: string;
  workflowApproval?: (
    projectId: string,
    action: 'grant' | 'revoke',
    roleIds: string[] | '*',
    operations: import('@lody/shared/plugins/machine-rpc').DeclaredWorkflowGrant['allowed_ops']
  ) => Promise<void>;
  reserveSession?: import('./client-session-create').ReserveClientSession;
  dev: InternalExtensionTarget;
  enabled: boolean;
  inspection?: Omit<PluginInspection, 'manifest' | 'clientDigest'>;
  setSecret?: (fieldKey: string, value: string) => Promise<void>;
  control?: (
    action: InspectorAction,
    changes?: Record<string, string | number | boolean>,
    projectId?: string
  ) => Promise<NonNullable<ClientCatalogInstallation['inspection']>>;
}
export class WorkspaceClientPlugins {
  private readonly host = new ClientPluginHost();
  private catalog: readonly ClientCatalogInstallation[] = [];
  private disposed = false;
  private revision = 0;
  private listeners = new Set<() => void>();
  private online = new Set<string>();
  private localOnly = new Set<string>();
  constructor(
    readonly workspaceId: string,
    readonly storageNamespace: string
  ) {}
  projectWriter?: (
    entry: ClientCatalogInstallation,
    machine: string,
    project: string,
    changes: Record<string, string | number | boolean>
  ) => Promise<void>;
  snapshot = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish() {
    this.revision++;
    this.listeners.forEach((listener) => listener());
  }
  installations() {
    return [...this.catalog];
  }
  hasActiveInstallation(sourceKey: string, pluginId: string, digest: string): boolean {
    return (
      !this.disposed &&
      !pluginSafeMode() &&
      this.catalog.some(
        (i) =>
          i.enabled && i.sourceKey === sourceKey && i.pluginId === pluginId && i.digest === digest
      )
    );
  }
  async setClientPluginEnabled(pluginId: string, enabled: boolean) {
    if (this.disposed || pluginSafeMode()) throw Error('Extension control unavailable');
    setBuiltinClientPluginEnabled(this.workspaceId, pluginId, enabled);
    const hasWorkspaceEntry = this.catalog.some(
      (entry) => entry.sourceKey === 'workspace' && entry.pluginId === pluginId
    );
    if (!hasWorkspaceEntry) return;
    await this.update(
      this.catalog.map((entry) =>
        entry.sourceKey === 'workspace' && entry.pluginId === pluginId
          ? Object.assign(entry, { enabled })
          : entry
      )
    );
  }
  private projectRows: WorkspaceFlockScanRow[] = [];
  setProjectRows(rows: WorkspaceFlockScanRow[]) {
    this.projectRows = rows;
    this.publish();
    return Promise.resolve();
  }
  setOnlineMachines(ids: readonly string[]) {
    this.online = new Set(ids);
  }
  setLocalOnlyMachines(ids: readonly string[]) {
    this.localOnly = new Set(ids);
  }
  machineOnline(id: string) {
    return this.online.has(id);
  }
  finishCatalogPoll() {
    this.publish();
  }
  missingRouteState(_plugin: string, _machine?: string) {
    return this.revision ? ('not_installed' as const) : ('resolving' as const);
  }
  routeInstallation(plugin: string, machine?: string) {
    const candidates = this.catalog.filter(
      (entry) =>
        entry.pluginId === plugin &&
        (!machine || entry.sourceKey === 'workspace' || entry.dev.machineId === machine)
    );
    const usable = candidates.filter(
      (entry) =>
        entry.enabled &&
        (entry.sourceKey === 'workspace' || this.machineOnline(entry.dev.machineId))
    );
    return (
      usable.find((entry) => !!entry.definition) ??
      usable[0] ??
      candidates.find((entry) => entry.sourceKey === 'workspace') ??
      candidates[0]
    );
  }
  /**
   * Resolves the installation that owns one machine's behavior for an extension.
   * A workspace installation of the same extension names a machine too, and it comes
   * first in the catalog, but it has no port; only a machine installation owns that
   * daemon's calls and machine-scoped configuration.
   */
  resolveMachine(
    plugin: string,
    machine: string,
    { allowDisabled = false }: { allowDisabled?: boolean } = {}
  ) {
    if (this.disposed || pluginSafeMode()) throw Error('Extension unavailable');
    if (!this.online.has(machine))
      throw Object.assign(Error('Machine offline'), { code: 'machine_offline' });
    const candidates = this.catalog.filter(
      (entry) =>
        entry.pluginId === plugin &&
        entry.sourceKey !== 'workspace' &&
        entry.dev.machineId === machine &&
        (allowDisabled || entry.enabled)
    );
    const entry = candidates.find((candidate) => candidate.machinePort) ?? candidates[0];
    if (!entry) {
      if (this.localOnly.has(machine))
        throw Object.assign(Error('Configure this extension on the selected machine'), {
          code: 'local_only',
        });
      throw Object.assign(Error('Extension unavailable on machine'), { code: 'not_found' });
    }
    return entry;
  }
  async update(entries: readonly ClientCatalogInstallation[]) {
    if (this.disposed) return;
    const next = entries.filter((entry) => entry.workspaceId === this.workspaceId);
    for (const entry of next) {
      entry.readProject = (machine, project) =>
        projectPluginValues(
          entry.dev.manifest,
          this.projectRows.find(
            (row) =>
              row.key[1] === machine && row.key[2] === entry.pluginId && row.key[3] === project
          )?.value
        );
    }
    for (const entry of next) {
      entry.configureProject = async (machine, project, changes) => {
        if (
          this.disposed ||
          pluginSafeMode() ||
          !this.hasActiveInstallation(entry.sourceKey, entry.pluginId, entry.digest) ||
          !this.projectWriter
        )
          throw Error('Project configuration unavailable');
        await this.projectWriter(entry, machine, project, changes);
      };
    }
    const previous = this.catalog;
    this.catalog = next;
    const tasks = [
      ...previous
        .filter(
          (entry) =>
            !next.some((n) => n.pluginId === entry.pluginId && n.sourceKey === entry.sourceKey)
        )
        .map((entry) => ({ entry, promise: this.host.reconcile(entry, null) })),
      ...next.map((entry) => ({
        entry,
        promise: this.host.reconcile(
          entry,
          entry.enabled && (entry.definition || entry.sourceKey === 'workspace')
            ? {
                ...entry,
                invalidations: JSON.stringify(
                  next
                    .filter((target) => target.pluginId === entry.pluginId && !target.definition)
                    .map((target) => [
                      target.sourceKey,
                      target.digest,
                      target.invalidations,
                      target.enabled,
                    ])
                    .sort()
                ),
              }
            : null
        ),
      })),
    ];
    const results = await Promise.allSettled(tasks.map((task) => task.promise));
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        clientDiagnostics.report(
          tasks[index]!.entry,
          'registration_failed',
          String(result.reason)
        );
      }
    });
    if (!this.disposed) this.publish();
  }
  async close() {
    this.disposed = true;
    const entries = this.catalog;
    this.catalog = [];
    entries.forEach((entry) => clientDiagnostics.clear(entry));
    await this.host.close();
  }
}
const Context = createContext<WorkspaceClientPlugins | null>(null);
export { Context as WorkspaceClientPluginsContext };
export const useWorkspaceClientPlugins = () => {
  const owner = useContext(Context);
  const enabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  return enabled ? owner : null;
};
export function ClientPluginHostProvider({
  admission,
  children,
}: {
  admission: { storageNamespace: string; workspaceId: string; signal: AbortSignal } | null;
  children: ReactNode;
}) {
  const enabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  const [binding, setBinding] = useState<{
    admission: NonNullable<typeof admission>;
    owner: WorkspaceClientPlugins;
  } | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !admission || admission.signal.aborted) return;
    const { workspaceId, signal } = admission;
    const owner = new WorkspaceClientPlugins(workspaceId, admission.storageNamespace);
    const subscriptions = new AbortController();
    const close = () => {
      if (subscriptions.signal.aborted) return;
      subscriptions.abort();
      void owner.close().catch((error) => console.error('Plugin cleanup failed', error));
      setBinding(null);
    };
    commands.onInvoked(
      (commandId) =>
        clientPluginEvents.publish('ui.command.invoked', {
          workspace: { workspaceId } as WorkspaceRef,
          commandId,
        }),
      subscriptions.signal
    );
    signal.addEventListener('abort', close, { once: true });
    setBinding({ admission, owner });
    return () => {
      signal.removeEventListener('abort', close);
      close();
    };
  }, [admission, enabled]);
  const owner =
    enabled && binding && binding.admission === admission && !admission.signal.aborted
      ? binding.owner
      : null;
  return (
    <Context.Provider value={owner}>
      <PluginSecretEditorProvider>
        {owner && (
          <>
            <PluginCatalogSubscriber />
          </>
        )}
        <PluginFileIcons workspaceId={owner?.workspaceId}>{children}</PluginFileIcons>
      </PluginSecretEditorProvider>
    </Context.Provider>
  );
}
