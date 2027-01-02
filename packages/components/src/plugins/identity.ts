export type CanonicalJsonKey = string & { readonly __brand: 'CanonicalJsonKey' };
export type InstallationSlotKey = string & { readonly __brand: 'InstallationSlotKey' };
export type SurfaceSourceKey = string & { readonly __brand: 'SurfaceSourceKey' };
export type SurfaceSlotKey = string & { readonly __brand: 'SurfaceSlotKey' };
export type ShellGenerationKey = string & { readonly __brand: 'ShellGenerationKey' };
export type ThemePaletteKey = string & { readonly __brand: 'ThemePaletteKey' };
export type PluginCommandKey = string & { readonly __brand: 'PluginCommandKey' };
export type PluginStorageScopeKey = string & { readonly __brand: 'PluginStorageScopeKey' };
export type PluginQueryTargetKey = string & { readonly __brand: 'PluginQueryTargetKey' };
export type PluginQueryCacheKey = string & { readonly __brand: 'PluginQueryCacheKey' };
export type ConfigTargetKey = string & { readonly __brand: 'ConfigTargetKey' };
export type WorkflowBindingKey = string & { readonly __brand: 'WorkflowBindingKey' };
export type TranscriptBlockSurfaceKey = string & {
  readonly __brand: 'TranscriptBlockSurfaceKey';
};
export type TranscriptToolCallKey = string & { readonly __brand: 'TranscriptToolCallKey' };
export type TranscriptToolSurfaceKey = string & {
  readonly __brand: 'TranscriptToolSurfaceKey';
};

export type TupleAtom = string | number | boolean | null | undefined;

export function encodeTuple(parts: readonly TupleAtom[]): string {
  let out = '';
  for (const part of parts) {
    if (part === undefined) out += 'u;';
    else if (part === null) out += 'n;';
    else if (typeof part === 'boolean') out += part ? 't;' : 'f;';
    else if (typeof part === 'number') out += `#${String(part)};`;
    else out += `s${part.length}:${part};`;
  }
  return out;
}

function serializeCanonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(serializeCanonical).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + serializeCanonical(v)).join(',') + '}'
  );
}

export function canonicalJsonKey(value: unknown): CanonicalJsonKey {
  return serializeCanonical(value) as CanonicalJsonKey;
}

export function installationSlotKey(key: {
  readonly workspaceId: string;
  readonly sourceKey: string;
  readonly pluginId: string;
}): InstallationSlotKey {
  return encodeTuple([key.workspaceId, key.sourceKey, key.pluginId]) as InstallationSlotKey;
}

export function surfaceSourceKey(entry: {
  readonly pluginId: string;
  readonly sourceKey: string;
  readonly digest: string;
}): SurfaceSourceKey {
  return encodeTuple([entry.pluginId, entry.sourceKey, entry.digest]) as SurfaceSourceKey;
}

export function surfaceSlotKey(source: string, id: string, kind: string): SurfaceSlotKey {
  return encodeTuple([source, id, kind]) as SurfaceSlotKey;
}

export function shellGenerationKey(kind: string, id: string): ShellGenerationKey {
  return encodeTuple([kind, id]) as ShellGenerationKey;
}

export function themePaletteKey(
  key: {
    readonly workspaceId: string;
    readonly sourceKey: string;
    readonly pluginId: string;
  },
  id: string
): ThemePaletteKey {
  return encodeTuple([key.workspaceId, key.sourceKey, key.pluginId, id]) as ThemePaletteKey;
}

export function pluginCommandKey(
  workspaceId: string,
  pluginId: string,
  commandId: string
): PluginCommandKey {
  return `plugin:${encodeTuple([workspaceId, pluginId, commandId])}` as PluginCommandKey;
}

export function pluginStorageScopeKey(sourceKey: string, pluginId: string): PluginStorageScopeKey {
  return encodeTuple([sourceKey, pluginId]) as PluginStorageScopeKey;
}

export function pluginQueryTargetKey(target: {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly sessionId?: string;
  readonly projectId?: string;
}): PluginQueryTargetKey {
  return encodeTuple([
    target.workspaceId,
    target.machineId,
    target.sessionId ?? target.projectId ?? null,
  ]) as PluginQueryTargetKey;
}

export function pluginQueryCacheKey(
  id: string,
  scope: string,
  target: string,
  input: unknown
): PluginQueryCacheKey {
  return encodeTuple([id, scope, target, canonicalJsonKey(input)]) as PluginQueryCacheKey;
}

export function configTargetKey(
  scope: string,
  workspaceId: string,
  machineId: string,
  projectId: string
): ConfigTargetKey {
  return encodeTuple([scope, workspaceId, machineId, projectId]) as ConfigTargetKey;
}

export function workflowBindingKey(parts: readonly (string | undefined)[]): WorkflowBindingKey {
  return encodeTuple(parts) as WorkflowBindingKey;
}

export function transcriptBlockSurfaceKey(
  sessionId: string,
  blockId: string,
  pluginId: string,
  slotId: string,
  digest: string
): TranscriptBlockSurfaceKey {
  return encodeTuple([sessionId, blockId, pluginId, slotId, digest]) as TranscriptBlockSurfaceKey;
}

export function transcriptToolCallKey(
  workspaceId: string,
  sessionId: string,
  toolCallId: string
): TranscriptToolCallKey {
  return encodeTuple([workspaceId, sessionId, toolCallId]) as TranscriptToolCallKey;
}

export function transcriptToolSurfaceKey(
  callKey: string,
  sourceKey: string,
  pluginId: string,
  slotId: string,
  digest: string
): TranscriptToolSurfaceKey {
  return encodeTuple([callKey, sourceKey, pluginId, slotId, digest]) as TranscriptToolSurfaceKey;
}

export function sameCatalogMachines(
  a: readonly { readonly machineId: string; readonly owner: boolean }[],
  b: readonly { readonly machineId: string; readonly owner: boolean }[]
): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b[index];
      return (
        other !== undefined && item.machineId === other.machineId && item.owner === other.owner
      );
    })
  );
}
