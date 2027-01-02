import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { internalExtensionsFeatureEnabledAtom } from '../atoms/settings';
import {
  createLodyQueryClient,
  EnsureQueryClientProvider,
} from '../lib/query-client';
import {
  invalidatePluginMachineRpc,
  invalidatePluginQueriesForPlugin,
} from '../queries/plugins';
import { type MachineId, type SessionId, type SessionMeta, type WorkspaceFlockScanRow } from '@lody/shared';
import { readStoredProjectPluginValues } from '@lody/shared/plugins/project-config';
import {
  acquireWorkspaceSettingsFieldsRegistry,
  PluginSecretEditorProvider,
  releaseWorkspaceSettingsFieldsRegistry,
  type SettingsFieldsSlotRegistry,
} from './settings-fields';
import { PluginConfirmDialogProvider } from './plugin-confirm-dialog';
import {
  acquireWorkspaceDiagnosticsStore,
  releaseWorkspaceDiagnosticsStore,
  type ClientDiagnosticsStore,
} from './client-diagnostics';
import { commands } from '../lib/commands/registry';
import {
  acquireWorkspacePluginEvents,
  releaseWorkspacePluginEvents,
  type ClientPluginEvents,
} from './client-events';
import {
  acquireWorkspaceComposerRegistry,
  releaseWorkspaceComposerRegistry,
  type ComposerPluginRegistry,
} from './composer-contributions';
import {
  acquireWorkspaceTransformRegistry,
  releaseWorkspaceTransformRegistry,
  type ComposerTransformRegistry,
} from './composer-before-send';
import {
  acquireWorkspaceDraftComposerRegistry,
  releaseWorkspaceDraftComposerRegistry,
  type DraftComposerRegistry,
} from './workspace-navigation';
import {
  acquireWorkspaceTranscriptRegistry,
  releaseWorkspaceTranscriptRegistry,
  type TranscriptSurfaceRegistry,
} from './transcript-surfaces';
import type { WorkspaceRef } from '@lody/plugin-sdk';
import { PluginCatalogSubscriber } from './catalog-subscriber';
import {
  hasBuiltinClientScopedConfig,
  readBuiltinClientPluginConfig,
  setBuiltinClientPluginEnabled,
  writeBuiltinClientPluginConfig,
} from './builtins/catalog';
import { isBuiltinClientDigest } from './builtins/manifest-text';
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { ClientPluginHost, type ClientInstallation, type InstallationKey } from './client-host';
import { closeClientPluginStorage } from './client-storage';
import { canonicalJsonKey } from './identity';
import {
  acquireWorkspaceShellRegistry,
  acquireWorkspaceSidebarRowStore,
  PluginFileIcons,
  releaseWorkspaceShellRegistry,
  releaseWorkspaceSidebarRowStore,
  type ShellSurfaceRegistry,
  type SidebarSessionRowStore,
} from './shell-surfaces';
import { pluginSafeMode } from './safe-mode';

interface InternalExtensionTarget {
  workspaceId: string;
  machineId: string;
  manifest: import('@lody/shared/plugins/manifest-schema').PluginManifest;
  owner: boolean;
}

import type { PluginInspection, InspectorAction } from '../components/settings/plugin-inspector';

export interface MachineControlPort {
  readonly control?: (
    action: InspectorAction,
    changes?: Record<string, string | number | boolean | null>,
    projectId?: string
  ) => Promise<NonNullable<ClientCatalogInstallation['inspection']>>;
  readonly setSecret?: (
    fieldKey: string,
    value: string
  ) => Promise<NonNullable<ClientCatalogInstallation['inspection']> | void>;
}

export interface ProjectConfigPort {
  readonly projectValues?: PluginInspection['projectValues'];
  readonly read: (
    machine: string,
    project: string
  ) => Record<string, string | number | boolean> | undefined;
  readonly configure: (
    machineId: string,
    projectId: string,
    changes: Record<string, string | number | boolean | null>
  ) => Promise<void>;
}

export interface ClientConfigPort {
  readonly preferences: Readonly<Record<string, string | number | boolean>>;
  readonly configure: (changes: Record<string, string | number | boolean | null>) => Promise<void>;
}

export interface WorkflowGrantPort {
  readonly binding: string;
  readonly declaredGrant?: Omit<
    import('@lody/shared/plugins/machine-rpc').DeclaredWorkflowGrant,
    'signature'
  >;
  readonly approve: (
    projectId: string,
    action: 'grant' | 'revoke',
    roleIds: string[] | '*',
    operations: import('@lody/shared/plugins/machine-rpc').DeclaredWorkflowGrant['allowed_ops']
  ) => Promise<void>;
}

export interface PluginInstallationPorts {
  readonly machineCall?: import('./query-bindings').PluginCallPort;
  readonly control?: MachineControlPort;
  readonly projectConfig?: ProjectConfigPort;
  readonly clientConfig?: ClientConfigPort;
  readonly workflowGrant?: WorkflowGrantPort;
  readonly reserveSession?: import('./client-session-create').ReserveClientSession;
}

export interface PluginInstallationIdentity extends InstallationKey {
  readonly workspaceId: string;
  readonly sourceKey: InstallationKey['sourceKey'];
  readonly pluginId: string;
  readonly machineId: string;
}

export interface ClientCatalogInstallation extends ClientInstallation {
  ports?: PluginInstallationPorts;
  readProject?: (
    machine: string,
    project: string
  ) => Record<string, string | number | boolean> | undefined;
  projectValues?: PluginInspection['projectValues'];
  clientPreferences?: Readonly<Record<string, string | number | boolean>>;
  invalidations?: number;
  machinePort?: import('./query-bindings').PluginCallPort;
  configureProject?: (
    machineId: string,
    projectId: string,
    changes: Record<string, string | number | boolean | null>
  ) => Promise<void>;
  configureClient?: (changes: Record<string, string | number | boolean | null>) => Promise<void>;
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
  setSecret?: (
    fieldKey: string,
    value: string
  ) => Promise<NonNullable<ClientCatalogInstallation['inspection']> | void>;
  control?: (
    action: InspectorAction,
    changes?: Record<string, string | number | boolean | null>,
    projectId?: string
  ) => Promise<NonNullable<ClientCatalogInstallation['inspection']>>;
}

export interface PluginInstallationRecord extends Readonly<ClientCatalogInstallation> {
  readonly identity: PluginInstallationIdentity;
  readonly manifest: import('@lody/shared/plugins/manifest-schema').PluginManifest;
  readonly owner: boolean;
  readonly machineId: string;
  readonly invalidations: number;
  readonly configurationKey: string;
  readonly ports: PluginInstallationPorts;
}

export class WorkspacePluginRuntimeStore {
  readonly shell: ShellSurfaceRegistry;
  readonly sidebarRows: SidebarSessionRowStore;
  readonly transcript: TranscriptSurfaceRegistry;
  readonly transforms: ComposerTransformRegistry;
  readonly composer: ComposerPluginRegistry;
  readonly draftComposers: DraftComposerRegistry;
  readonly diagnostics: ClientDiagnosticsStore;
  readonly events: ClientPluginEvents;
  readonly settingsFields: SettingsFieldsSlotRegistry;

  constructor(
    readonly workspaceId: string,
    owner: object
  ) {
    this.shell = acquireWorkspaceShellRegistry(workspaceId, owner);
    this.sidebarRows = acquireWorkspaceSidebarRowStore(workspaceId, owner);
    this.transcript = acquireWorkspaceTranscriptRegistry(workspaceId, owner);
    this.transforms = acquireWorkspaceTransformRegistry(workspaceId, owner);
    this.composer = acquireWorkspaceComposerRegistry(workspaceId, owner);
    this.draftComposers = acquireWorkspaceDraftComposerRegistry(workspaceId, owner);
    this.diagnostics = acquireWorkspaceDiagnosticsStore(workspaceId, owner);
    this.events = acquireWorkspacePluginEvents(workspaceId, owner);
    this.settingsFields = acquireWorkspaceSettingsFieldsRegistry(workspaceId, owner);
  }

  dispose(): void {
    releaseWorkspaceShellRegistry(this.workspaceId, this.shell);
    releaseWorkspaceSidebarRowStore(this.workspaceId, this.sidebarRows);
    releaseWorkspaceTranscriptRegistry(this.workspaceId, this.transcript);
    releaseWorkspaceComposerRegistry(this.workspaceId, this.composer);
    releaseWorkspaceTransformRegistry(this.workspaceId, this.transforms);
    releaseWorkspaceDraftComposerRegistry(this.workspaceId, this.draftComposers);
    releaseWorkspaceDiagnosticsStore(this.workspaceId, this.diagnostics);
    releaseWorkspacePluginEvents(this.workspaceId, this.events);
    releaseWorkspaceSettingsFieldsRegistry(this.workspaceId, this.settingsFields);
  }
}

const activeOwners = new Map<string, WorkspaceClientPlugins>();
const stores = new Map<string, WorkspacePluginRuntimeStore>();

export function getActiveWorkspaceClientPlugins(
  workspaceId: string
): WorkspaceClientPlugins | undefined {
  return activeOwners.get(workspaceId);
}

export function getWorkspacePluginStore(
  workspaceId: string
): WorkspacePluginRuntimeStore | undefined {
  return stores.get(workspaceId);
}

export function resetWorkspacePluginStoresForTests(): void {
  const owners = [...activeOwners.values()];
  const orphanStores = [...stores.values()];
  activeOwners.clear();
  stores.clear();
  for (const owner of owners) {
    owner.store.dispose();
    void owner.close().catch(() => {});
  }
  for (const store of orphanStores) {
    store.dispose();
  }
}

export class WorkspaceClientPlugins {
  private readonly host = new ClientPluginHost();
  readonly store: WorkspacePluginRuntimeStore;
  private catalog: readonly PluginInstallationRecord[] = [];
  private disposed = false;
  private revision = 0;
  private listeners = new Set<() => void>();
  private online = new Set<string>();
  private localOnly = new Set<string>();
  private projectRows: WorkspaceFlockScanRow[] = [];
  private hasProjectRows = false;
  private visibleSessions = new Map<SessionId, SessionMeta>();
  private visibleMachineIds: ReadonlySet<MachineId> = new Set();
  private navigationScopeReady = false;
  private readonly activeGenerations = new Map<string, string>();
  private boundQueryClient: QueryClient | null = null;
  private readonly fallbackQueryClient = createLodyQueryClient({ gcTime: Infinity });
  private readonly eventsController = new AbortController();

  constructor(
    readonly workspaceId: string,
    readonly storageNamespace: string
  ) {
    this.store = new WorkspacePluginRuntimeStore(workspaceId, this);
    stores.set(workspaceId, this.store);
    activeOwners.set(workspaceId, this);
    const bus = this.store.events.subscribe(workspaceId, this.eventsController.signal, () => {});
    bus.on('session.tool.completed', (event) => {
      if (this.disposed) return;
      if (event.toolCall.toolName.startsWith('plugin__')) {
        invalidatePluginMachineRpc(
          this.getQueryClient(),
          this.workspaceId,
          event.machine.machineId
        );
      }
    });
  }

  bindQueryClient(client: QueryClient): void {
    this.boundQueryClient = client;
  }

  getQueryClient(): QueryClient {
    return this.boundQueryClient ?? this.fallbackQueryClient;
  }

  projectWriter?: (
    entry: PluginInstallationRecord,
    machine: string,
    project: string,
    changes: Record<string, string | number | boolean | null>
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

  installations(): PluginInstallationRecord[] {
    return [...this.catalog];
  }

  findInstallation(sourceKey: string, pluginId: string): PluginInstallationRecord | undefined {
    return this.catalog.find(
      (entry) => entry.sourceKey === sourceKey && entry.pluginId === pluginId
    );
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
          ? this.deriveInstallationRecord(entry, { enabled })
          : entry
      )
    );
  }

  private computeConfigurationKey(params: {
    sourceKey: InstallationKey['sourceKey'];
    pluginId: string;
    manifest: import('@lody/shared/plugins/manifest-schema').PluginManifest;
    clientPreferences?: Readonly<Record<string, string | number | boolean>>;
    inspection?: ClientCatalogInstallation['inspection'];
    projectValues?: PluginInspection['projectValues'];
  }): string {
    if (params.sourceKey === 'workspace') {
      const hasProjectFields = Object.values(params.manifest.config ?? {}).some(
        (f) => f.scope === 'project'
      );
      const workspaceProjectRows = hasProjectFields
        ? this.projectRows
            .filter(
              (row) =>
                row.key[2] === params.pluginId &&
                typeof row.key[1] === 'string' &&
                typeof row.key[3] === 'string'
            )
            .map(
              (row) =>
                [
                  String(row.key[1]),
                  String(row.key[3]),
                  readStoredProjectPluginValues(params.manifest, row.value),
                ] as const
            )
            .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
        : undefined;
      return canonicalJsonKey([params.manifest, params.clientPreferences, workspaceProjectRows]);
    }
    return canonicalJsonKey([
      params.manifest,
      params.inspection?.preferences,
      params.projectValues,
    ]);
  }

  private deriveInstallationRecord(
    input: ClientCatalogInstallation,
    overrides?: {
      readonly enabled?: boolean;
      readonly inspection?: ClientCatalogInstallation['inspection'];
      readonly clientPreferences?: Readonly<Record<string, string | number | boolean>>;
    }
  ): PluginInstallationRecord {
    const manifest = input.dev.manifest;
    const machineId = input.machineId ?? input.dev.machineId;
    const ownerFlag = input.dev.owner;
    const enabled = overrides?.enabled ?? input.enabled;
    const inspection =
      overrides && 'inspection' in overrides ? overrides.inspection : input.inspection;

    const computedProjectValues =
      this.hasProjectRows || this.projectRows.length > 0
        ? Object.freeze(
            Object.fromEntries(
              this.projectRows.flatMap((row) =>
                row.key[1] === input.dev.machineId &&
                row.key[2] === input.pluginId &&
                typeof row.key[3] === 'string'
                  ? [[row.key[3], readStoredProjectPluginValues(manifest, row.value)]]
                  : []
              )
            )
          )
        : input.projectValues;

    const readProject = (machine: string, project: string) => {
      const row = this.projectRows.find(
        (candidate) =>
          candidate.key[1] === machine &&
          candidate.key[2] === input.pluginId &&
          candidate.key[3] === project
      );
      if (row !== undefined) {
        return readStoredProjectPluginValues(manifest, row.value);
      }
      if (!this.hasProjectRows && machine === input.dev.machineId && computedProjectValues) {
        return readStoredProjectPluginValues(manifest, computedProjectValues[project]);
      }
      return readStoredProjectPluginValues(manifest, undefined);
    };

    const configureProject = async (
      machine: string,
      project: string,
      changes: Record<string, string | number | boolean | null>
    ) => {
      const current = this.findInstallation(input.sourceKey, input.pluginId);
      if (
        this.disposed ||
        pluginSafeMode() ||
        !current ||
        !this.hasActiveInstallation(input.sourceKey, input.pluginId, input.digest) ||
        !this.projectWriter
      )
        throw Error('Project configuration unavailable');
      await this.projectWriter(current, machine, project, changes);
    };

    const projectConfigPort: ProjectConfigPort = Object.freeze({
      ...(computedProjectValues !== undefined ? { projectValues: computedProjectValues } : {}),
      read: readProject,
      configure: configureProject,
    });

    const isBuiltinClientScoped =
      input.sourceKey === 'workspace' &&
      isBuiltinClientDigest(input.digest) &&
      hasBuiltinClientScopedConfig(manifest);

    const clientPreferences = isBuiltinClientScoped
      ? (overrides?.clientPreferences ??
        input.clientPreferences ??
        readBuiltinClientPluginConfig(this.workspaceId, manifest))
      : (overrides?.clientPreferences ?? input.clientPreferences);

    const configureClient = isBuiltinClientScoped
      ? async (changes: Record<string, string | number | boolean | null>) => {
          if (
            this.disposed ||
            pluginSafeMode() ||
            !this.hasActiveInstallation(input.sourceKey, input.pluginId, input.digest)
          )
            throw Error('Extension configuration unavailable');
          const nextPrefs = writeBuiltinClientPluginConfig(this.workspaceId, manifest, changes);
          const nextCatalog = this.catalog.map((candidate) =>
            candidate.sourceKey === input.sourceKey && candidate.pluginId === input.pluginId
              ? this.deriveInstallationRecord(candidate, { clientPreferences: nextPrefs })
              : candidate
          );
          this.catalog = nextCatalog;
          this.publish();
          await this.update(nextCatalog);
        }
      : input.configureClient;

    const clientConfigPort: ClientConfigPort | undefined =
      clientPreferences !== undefined && configureClient !== undefined
        ? Object.freeze({
            preferences: clientPreferences,
            configure: configureClient,
          })
        : undefined;

    const machineCall = input.ports?.machineCall ?? input.machinePort;
    const controlFn = input.ports?.control?.control ?? input.control;
    const setSecretFn = input.ports?.control?.setSecret ?? input.setSecret;
    const controlPort: MachineControlPort | undefined =
      controlFn || setSecretFn
        ? Object.freeze({
            ...(controlFn ? { control: controlFn } : {}),
            ...(setSecretFn ? { setSecret: setSecretFn } : {}),
          })
        : undefined;

    const workflowGrant: WorkflowGrantPort | undefined =
      input.ports?.workflowGrant ??
      (input.workflowApproval && input.workflowBinding
        ? Object.freeze({
            binding: input.workflowBinding,
            ...(input.declaredGrant ? { declaredGrant: input.declaredGrant } : {}),
            approve: input.workflowApproval,
          })
        : undefined);

    const reserveSession = input.ports?.reserveSession ?? input.reserveSession;

    const ports: PluginInstallationPorts = Object.freeze({
      ...(machineCall ? { machineCall } : {}),
      ...(controlPort ? { control: controlPort } : {}),
      projectConfig: projectConfigPort,
      ...(clientConfigPort ? { clientConfig: clientConfigPort } : {}),
      ...(workflowGrant ? { workflowGrant } : {}),
      ...(reserveSession ? { reserveSession } : {}),
    });

    const configurationKey = this.computeConfigurationKey({
      sourceKey: input.sourceKey,
      pluginId: input.pluginId,
      manifest,
      clientPreferences,
      inspection,
      projectValues: computedProjectValues,
    });

    const identity: PluginInstallationIdentity = Object.freeze({
      workspaceId: input.workspaceId,
      sourceKey: input.sourceKey,
      pluginId: input.pluginId,
      machineId,
    });

    const invalidations = typeof input.invalidations === 'number' ? input.invalidations : 0;

    const draft: Record<string, unknown> = { ...input, enabled };
    if (overrides && 'inspection' in overrides) {
      draft.inspection = inspection;
    }
    if (
      this.hasProjectRows ||
      this.projectRows.length > 0 ||
      Object.prototype.propertyIsEnumerable.call(input, 'projectValues')
    ) {
      draft.projectValues = computedProjectValues;
    }
    if (
      clientPreferences !== undefined ||
      Object.prototype.propertyIsEnumerable.call(input, 'clientPreferences')
    ) {
      draft.clientPreferences = clientPreferences;
    }

    const descriptor = (prop: string, value: unknown): PropertyDescriptor => ({
      value,
      writable: false,
      configurable: false,
      enumerable: Object.prototype.propertyIsEnumerable.call(input, prop),
    });

    const descriptors: PropertyDescriptorMap = {
      identity: descriptor('identity', identity),
      manifest: descriptor('manifest', manifest),
      owner: descriptor('owner', ownerFlag),
      machineId: descriptor('machineId', machineId),
      invalidations: descriptor('invalidations', invalidations),
      configurationKey: descriptor('configurationKey', configurationKey),
      ports: descriptor('ports', ports),
      readProject: descriptor('readProject', projectConfigPort.read),
      configureProject: descriptor('configureProject', projectConfigPort.configure),
    };
    if (configureClient !== undefined) {
      descriptors.configureClient = descriptor('configureClient', configureClient);
    }
    if (machineCall !== undefined) {
      descriptors.machinePort = descriptor('machinePort', machineCall);
    }
    if (controlFn !== undefined) {
      descriptors.control = descriptor('control', controlFn);
    }
    if (setSecretFn !== undefined) {
      descriptors.setSecret = descriptor('setSecret', setSecretFn);
    }
    if (workflowGrant !== undefined) {
      descriptors.workflowBinding = descriptor('workflowBinding', workflowGrant.binding);
      descriptors.workflowApproval = descriptor('workflowApproval', workflowGrant.approve);
      if (workflowGrant.declaredGrant !== undefined) {
        descriptors.declaredGrant = descriptor('declaredGrant', workflowGrant.declaredGrant);
      }
    }
    if (reserveSession !== undefined) {
      descriptors.reserveSession = descriptor('reserveSession', reserveSession);
    }

    Object.defineProperties(draft, descriptors);
    return Object.freeze(draft) as unknown as PluginInstallationRecord;
  }

  setProjectRows(rows: WorkspaceFlockScanRow[]) {
    this.hasProjectRows = true;
    this.projectRows = rows;
    return this.update(this.catalog);
  }

  applyMachineInspection(
    sourceKey: string,
    pluginId: string,
    inspection: NonNullable<ClientCatalogInstallation['inspection']>
  ) {
    if (this.disposed) return;
    let updatedMachineId: string | undefined;
    this.catalog = this.catalog.map((entry) => {
      if (entry.sourceKey !== sourceKey || entry.pluginId !== pluginId) return entry;
      updatedMachineId = entry.machineId;
      return this.deriveInstallationRecord(entry, { inspection });
    });
    if (updatedMachineId !== undefined) {
      this.publish();
      invalidatePluginMachineRpc(this.getQueryClient(), this.workspaceId, updatedMachineId);
    }
  }

  setOnlineMachines(ids: readonly string[]) {
    this.online = new Set(ids);
  }
  setLocalOnlyMachines(ids: readonly string[]) {
    this.localOnly = new Set(ids);
  }
  setVisibleNavigationScope(
    sessions: ReadonlyMap<SessionId, SessionMeta>,
    machineIds: ReadonlySet<MachineId>
  ) {
    if (this.disposed) return;
    this.visibleSessions = new Map(sessions);
    this.visibleMachineIds = new Set(machineIds);
    this.navigationScopeReady = true;
  }
  clearVisibleNavigationScope() {
    this.visibleSessions.clear();
    this.visibleMachineIds = new Set();
    this.navigationScopeReady = false;
  }
  hasVisibleNavigationScope(): boolean {
    return this.navigationScopeReady;
  }
  getVisibleSession(sessionId: string): SessionMeta | undefined {
    return this.visibleSessions.get(sessionId as SessionId);
  }
  hasVisibleMachine(machineId: string): boolean {
    return this.visibleMachineIds.has(machineId as MachineId);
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
  routeInstallation(plugin: string, machine?: string): PluginInstallationRecord | undefined {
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
  ): PluginInstallationRecord {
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
    const entry = candidates.find((candidate) => candidate.ports.machineCall) ?? candidates[0];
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
    const next = entries
      .filter((entry) => entry.workspaceId === this.workspaceId)
      .map((entry) => this.deriveInstallationRecord(entry));
    const previous = this.catalog;
    this.catalog = next;
    for (const removed of previous) {
      if (removed.sourceKey === 'workspace') continue;
      if (!next.some((n) => n.sourceKey === removed.sourceKey && n.pluginId === removed.pluginId)) {
        invalidatePluginQueriesForPlugin(
          this.getQueryClient(),
          this.workspaceId,
          removed.pluginId,
          removed.machineId
        );
      }
    }
    for (const entry of next) {
      if (entry.sourceKey === 'workspace') continue;
      const prior = previous.find(
        (p) => p.sourceKey === entry.sourceKey && p.pluginId === entry.pluginId
      );
      if (
        (!prior && entry.enabled) ||
        (prior &&
          (prior.invalidations !== entry.invalidations ||
            prior.enabled !== entry.enabled ||
            prior.digest !== entry.digest))
      ) {
        invalidatePluginQueriesForPlugin(
          this.getQueryClient(),
          this.workspaceId,
          entry.pluginId,
          entry.machineId
        );
      }
    }
    const tasks = [
      ...previous
        .filter(
          (entry) =>
            !next.some((n) => n.pluginId === entry.pluginId && n.sourceKey === entry.sourceKey)
        )
        .map((entry) => {
          const slotId = `${entry.sourceKey}\0${entry.pluginId}`;
          this.activeGenerations.delete(slotId);
          this.store.diagnostics.clear(entry);
          return {
            entry,
            slotId,
            generationKey: null as string | null,
            promise: this.host.reconcile(entry.identity, null),
          };
        }),
      ...next.map((entry) => {
        const slotId = `${entry.sourceKey}\0${entry.pluginId}`;
        const activeTarget =
          entry.enabled && (entry.definition || entry.sourceKey === 'workspace')
            ? {
                workspaceId: entry.workspaceId,
                sourceKey: entry.sourceKey,
                pluginId: entry.pluginId,
                definition: entry.definition,
                assets: entry.assets,
                digest: entry.digest,
                machineId: entry.machineId,
                admissionKey: entry.admissionKey,
                configurationKey: entry.configurationKey,
                registry: entry.registry,
                invalidations: canonicalJsonKey(
                  next
                    .filter((target) => target.pluginId === entry.pluginId && !target.definition)
                    .map((target) => [
                      target.sourceKey,
                      target.digest,
                      target.invalidations,
                      target.enabled,
                    ])
                    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
                ),
              }
            : null;
        if (!activeTarget) {
          this.activeGenerations.delete(slotId);
          this.store.diagnostics.clear(entry);
          return {
            entry,
            slotId,
            generationKey: null as string | null,
            promise: this.host.reconcile(entry.identity, null),
          };
        }
        const generationKey = canonicalJsonKey([
          entry.sourceKey,
          entry.pluginId,
          entry.digest,
          entry.configurationKey,
          entry.admissionKey ?? null,
        ]);
        if (this.activeGenerations.get(slotId) !== generationKey) {
          this.activeGenerations.delete(slotId);
          this.store.diagnostics.clear(entry);
        }
        return {
          entry,
          slotId,
          generationKey,
          promise: this.host.reconcile(entry.identity, activeTarget),
        };
      }),
    ];
    const results = await Promise.allSettled(tasks.map((task) => task.promise));
    results.forEach((result, index) => {
      const task = tasks[index]!;
      if (result.status === 'rejected') {
        this.activeGenerations.delete(task.slotId);
        this.store.diagnostics.report(task.entry, 'registration_failed', String(result.reason));
      } else if (task.generationKey !== null) {
        this.activeGenerations.set(task.slotId, task.generationKey);
      }
    });
    if (!this.disposed) this.publish();
  }

  async close() {
    this.disposed = true;
    this.eventsController.abort();
    this.clearVisibleNavigationScope();
    const entries = this.catalog;
    this.catalog = [];
    this.activeGenerations.clear();
    entries.forEach((entry) => this.store.diagnostics.clear(entry));
    if (activeOwners.get(this.workspaceId) === this) {
      activeOwners.delete(this.workspaceId);
    }
    if (stores.get(this.workspaceId) === this.store) {
      stores.delete(this.workspaceId);
    }
    try {
      await this.host.close();
    } finally {
      this.fallbackQueryClient.clear();
      this.boundQueryClient = null;
      this.store.dispose();
      await closeClientPluginStorage(this.storageNamespace);
    }
  }
}

const Context = createContext<WorkspaceClientPlugins | null>(null);
export { Context as WorkspaceClientPluginsContext };

export const useWorkspaceClientPluginsState = () => {
  const owner = useContext(Context);
  const enabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  return { enabled, owner: enabled ? owner : null };
};

export const useWorkspaceClientPlugins = () => useWorkspaceClientPluginsState().owner;

function ClientPluginHostInner({
  admission,
  children,
}: {
  admission: { storageNamespace: string; workspaceId: string; signal: AbortSignal } | null;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const enabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  const [binding, setBinding] = useState<{
    admission: NonNullable<typeof admission>;
    owner: WorkspaceClientPlugins;
  } | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !admission || admission.signal.aborted) return;
    const { workspaceId, signal } = admission;
    const owner = new WorkspaceClientPlugins(workspaceId, admission.storageNamespace);
    owner.bindQueryClient(queryClient);
    const subscriptions = new AbortController();
    const close = () => {
      if (subscriptions.signal.aborted) return;
      subscriptions.abort();
      void owner.close().catch((error) => console.error('Plugin cleanup failed', error));
      setBinding(null);
    };
    commands.onInvoked(
      (commandId) =>
        owner.store.events.publish('ui.command.invoked', {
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
  }, [admission, enabled, queryClient]);
  const owner =
    enabled && binding && binding.admission === admission && !admission.signal.aborted
      ? binding.owner
      : null;
  owner?.bindQueryClient(queryClient);
  return (
    <Context.Provider value={owner}>
      <PluginConfirmDialogProvider>
        <PluginSecretEditorProvider>
          {owner && <PluginCatalogSubscriber />}
          <PluginFileIcons workspaceId={owner?.workspaceId}>{children}</PluginFileIcons>
        </PluginSecretEditorProvider>
      </PluginConfirmDialogProvider>
    </Context.Provider>
  );
}

export function ClientPluginHostProvider({
  admission,
  children,
}: {
  admission: { storageNamespace: string; workspaceId: string; signal: AbortSignal } | null;
  children: ReactNode;
}) {
  return (
    <EnsureQueryClientProvider>
      <ClientPluginHostInner admission={admission}>{children}</ClientPluginHostInner>
    </EnsureQueryClientProvider>
  );
}
