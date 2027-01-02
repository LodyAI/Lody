import type { PluginManifest } from './manifest-schema';

export type ProjectPluginValues = Record<string, string | number | boolean>;
export const projectConfigPrefix = (machine: string, plugin: string) => [
  'projectPluginConfig',
  machine,
  plugin,
];

function isValidProjectFieldValue(
  field: NonNullable<PluginManifest['config']>[string] | undefined,
  value: unknown
): value is string | number | boolean {
  if (!field || field.scope !== 'project') return false;
  if (field.type === 'select') {
    return typeof value === 'string' && field.options.some((o) => o.value === value);
  }
  if (typeof value !== field.type) return false;
  if (field.type === 'number') {
    return (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= (field.min ?? -Infinity) &&
      value <= (field.max ?? Infinity)
    );
  }
  return true;
}

export function readStoredProjectPluginValues(
  manifest: PluginManifest,
  raw: unknown
): ProjectPluginValues {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const values: ProjectPluginValues = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = Object.hasOwn(manifest.config ?? {}, key) ? manifest.config?.[key] : undefined;
    if (!isValidProjectFieldValue(field, value)) continue;
    Object.defineProperty(values, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return values;
}

export function projectPluginValues(manifest: PluginManifest, raw: unknown): ProjectPluginValues {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw Error('Invalid project configuration');
  const values: ProjectPluginValues = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const field = Object.hasOwn(manifest.config ?? {}, key) ? manifest.config?.[key] : undefined;
    if (!isValidProjectFieldValue(field, value))
      throw Error('Invalid project configuration field');
    values[key] = value;
  }
  if (new TextEncoder().encode(JSON.stringify(values)).length > 16384)
    throw Error('Project configuration exceeds 16 KiB');
  return values;
}
