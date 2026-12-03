import type { MachinePluginDefinition } from '@lody/plugin-sdk/machine';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { sorbet } from './sorbet';

export interface InternalExtension {
  machine: MachinePluginDefinition;
  manifest: PluginManifest;
  skills: Readonly<Record<string, string>>;
  roles: Readonly<Record<string, string>>;
}

export const internalExtensions = new Map<string, InternalExtension>([
  [sorbet.manifest.id, sorbet],
]);
