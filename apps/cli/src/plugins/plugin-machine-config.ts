import path from 'node:path';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { PrivateSecretStore } from '@/lib/private-secret-store';
import { z } from 'zod';

type Field = NonNullable<PluginManifest['config']>[string];
type Value = string | number | boolean;

export class MissingPluginConfiguration extends Error {}

export interface MachineConfigVault {
  read(key: string): Promise<string | undefined>;
  write(key: string, value: string): Promise<void>;
}

export function createFileMachineConfigVault(
  directory: string | (() => string) = () => path.join(getLodyDataDir(), 'plugin-config')
): MachineConfigVault & { remove(key: string): Promise<boolean> } {
  const store = new PrivateSecretStore(directory);
  return {
    remove: (key) => store.remove(key),
    read: (key) => store.read(key),
    write: (key, value) => store.write(key, value),
  };
}

export const systemMachineConfigVault: MachineConfigVault & {
  remove(key: string): Promise<boolean>;
} = createFileMachineConfigVault();

export function valueFor(field: Field, value: unknown): Value {
  switch (field.type) {
    case 'boolean':
      return z.boolean().parse(value);
    case 'number':
      return z
        .number()
        .min(field.min ?? -Infinity)
        .max(field.max ?? Infinity)
        .parse(value);
    case 'select':
      if (!field.options.some((o) => o.value === value)) throw new Error('Invalid selection');
  }
  return z.string().parse(value);
}
export function resolveProjectConfig(
  manifest: PluginManifest,
  values: Readonly<Record<string, unknown>> | undefined
) {
  const result: Record<string, Value> = Object.create(null);
  for (const [name, f] of Object.entries(manifest.config ?? {})) {
    if (f.scope !== 'project') continue;
    const v = values && Object.hasOwn(values, name) ? values[name] : f.default;
    if (v !== undefined) result[name] = valueFor(f, v);
    else if (f.required)
      throw new MissingPluginConfiguration(`Missing required project configuration: ${name}`);
  }
  return result;
}
export function machineConfig(
  manifest: PluginManifest,
  workspaceId: string,
  machineId: string,
  vault: MachineConfigVault = systemMachineConfigVault
) {
  const key = (name: string) => JSON.stringify([workspaceId, machineId, manifest.id, name]);
  const privateField = (field: Field) => field.type === 'secret' || field.scope === 'machine';
  return {
    async configured(preferences: Readonly<Record<string, unknown>>) {
      const names: string[] = [];
      for (const [name, field] of Object.entries(manifest.config ?? {})) {
        if (field.scope === 'project') continue;
        if (
          ('default' in field && field.default !== undefined) ||
          (privateField(field)
            ? (await vault.read(key(name))) !== undefined
            : Object.hasOwn(preferences, name))
        )
          names.push(name);
      }
      return names;
    },
    async set(name: string, value: unknown) {
      const field = Object.entries(manifest.config ?? {}).find(([k]) => k === name)?.[1];
      if (!field || !privateField(field)) throw new Error('Not a machine configuration field');
      await vault.write(key(name), JSON.stringify(valueFor(field, value)));
    },
    async resolve(preferences: Readonly<Record<string, unknown>> = {}) {
      const result: Record<string, Value> = Object.create(null);
      for (const [name, field] of Object.entries(manifest.config ?? {})) {
        if (field.scope === 'client' || field.scope === 'project') continue;
        const stored = privateField(field) ? await vault.read(key(name)) : undefined;
        const value =
          stored !== undefined
            ? JSON.parse(stored)
            : ((!privateField(field) && Object.hasOwn(preferences, name)
                ? preferences[name]
                : undefined) ?? ('default' in field ? field.default : undefined));
        if (value !== undefined) result[name] = valueFor(field, value);
        else if (field.required)
          throw new MissingPluginConfiguration(`Missing required configuration: ${name}`);
      }
      return result;
    },
  };
}
