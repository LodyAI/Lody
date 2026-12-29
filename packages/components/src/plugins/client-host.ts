import {
  beginShellGeneration,
  endShellGeneration,
  finishShellGeneration,
} from './shell-generation';
import type {
  ClientPluginDefinition,
  ClientPluginRegistry,
  ClientPluginCleanup,
} from '@lody/plugin-sdk/client';
export type StaticAssetFiles = (path: string) => Uint8Array;
import { PluginQueryRegistry } from './query-registry';
import { pluginSafeMode } from './safe-mode';

export interface InstallationKey {
  workspaceId: string;
  sourceKey: 'workspace' | 'local' | `machine:${string}`;
  pluginId: string;
}
export interface ClientInstallation extends InstallationKey {
  definition?: ClientPluginDefinition;
  assets?: StaticAssetFiles;
  digest: string;
  /** Machine-side nonce bumped by `ctx.invalidate`; a change refreshes this plugin's queries. */
  invalidations?: number | string;
  machineId?: string;
  primary?: boolean;
  admissionKey?: string;
  configurationKey?: string;
  registry: (
    files: StaticAssetFiles,
    signal: AbortSignal,
    queries: PluginQueryRegistry,
    primary?: boolean
  ) => ClientPluginRegistry;
}
interface Slot {
  admissionKey?: string;
  configurationKey?: string;
  controller: AbortController;
  digest: string;
  invalidations?: number | string;
  queries?: PluginQueryRegistry;
  ready: Promise<void>;
  cleanup?: ClientPluginCleanup;
  release?: Promise<void>;
}
/** Reconcile compiled definitions within the admitted workspace lifetime. */
export class ClientPluginHost {
  private readonly slots = new Map<string, Slot>();

  reconcile(key: InstallationKey, install: ClientInstallation | null): Promise<void> {
    if (pluginSafeMode()) install = null;
    const id = JSON.stringify([key.workspaceId, key.sourceKey, key.pluginId]);
    if (
      install &&
      (install.pluginId !== key.pluginId ||
        install.sourceKey !== key.sourceKey ||
        install.workspaceId !== key.workspaceId)
    )
      return Promise.reject(new Error('Installation identity mismatch'));
    const previous = this.slots.get(id);
    if (
      previous &&
      install &&
      install.digest === previous.digest &&
      install.configurationKey === previous.configurationKey &&
      install.admissionKey === previous.admissionKey &&
      !previous.controller.signal.aborted
    ) {
      if (install.invalidations !== previous.invalidations) {
        previous.invalidations = install.invalidations;
        previous.queries?.invalidateAll();
      }
      return previous.ready;
    }

    const slot: Slot = {
      controller: new AbortController(),
      admissionKey: install?.admissionKey,
      configurationKey: install?.configurationKey,
      digest: install?.digest ?? '',
      invalidations: install?.invalidations,
      ready: Promise.resolve(),
    };
    const continues =
      !!install &&
      !!previous &&
      !previous.controller.signal.aborted &&
      previous.admissionKey === install.admissionKey;
    beginShellGeneration(
      slot.controller.signal,
      continues ? previous.controller.signal : undefined
    );
    if (previous && !continues) endShellGeneration(previous.controller.signal);
    previous?.controller.abort();
    this.slots.set(id, slot);
    slot.ready = (async () => {
      if (previous?.cleanup) {
        slot.cleanup = () => {
          if (!previous.release) {
            previous.release = Promise.resolve()
              .then(() => previous.cleanup?.())
              .then(() => {
                previous.cleanup = undefined;
              })
              .finally(() => {
                previous.release = undefined;
              });
          }
          return previous.release;
        };
        await slot.cleanup();
        slot.cleanup = undefined;
      }
      const signal = slot.controller.signal;
      if (!install || signal.aborted) return;
      const files =
        install.assets ??
        (() => {
          throw new Error('Unknown built-in asset');
        });
      signal.throwIfAborted();
      if (pluginSafeMode()) {
        endShellGeneration(signal);
        slot.controller.abort();
        return;
      }
      const definition = install.definition;
      signal.throwIfAborted();
      if (pluginSafeMode()) {
        endShellGeneration(signal);
        slot.controller.abort();
        return;
      }
      const queries = new PluginQueryRegistry(signal);
      const registry = install.registry(files, signal, queries, install.primary);
      slot.queries = queries;
      slot.cleanup = definition?.register(registry) || undefined;
      finishShellGeneration(signal);
    })()
      .catch((error) => {
        if (this.slots.get(id) === slot) endShellGeneration(slot.controller.signal);
        slot.controller.abort();
        throw error;
      })
      .finally(() => {
        if (
          !slot.cleanup &&
          (!install || slot.controller.signal.aborted) &&
          this.slots.get(id) === slot
        )
          this.slots.delete(id);
      });
    return slot.ready;
  }
  async close() {
    const results = await Promise.allSettled(
      [...this.slots.keys()].map((id) => {
        const [workspaceId, sourceKey, pluginId] = JSON.parse(id);
        return this.reconcile({ workspaceId, sourceKey, pluginId }, null);
      })
    );
    const failures = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Extension cleanup failed');
  }
}
