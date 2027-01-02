import { FEEDBACK_TRIAGE_MANIFEST } from '@lody/shared/plugins/feedback-triage';
import worktrees from './worktrees';
import instabox from './instabox';
import inlineAttachments from './inline-attachments';
import pulse from './pulse';
import feedbackTriage from './feedback-triage';
import { aquaManifest } from './aqua';
import type { ClientCatalogInstallation } from '../client-host-provider';
import { builtinDigest } from './manifest-text';

export const BUILTIN_CLIENT_PLUGINS_ENABLEMENT_STORAGE_KEY =
  'lody:plugin-host:builtin-enablement:v1';
export const BUILTIN_CLIENT_PLUGINS_DISABLED_STORAGE_KEY = 'lody:plugin-host:disabled-builtins:v1';
export const BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY = 'lody:plugin-host:client-config:v1';

const LEGACY_INLINE_ATTACHMENTS_STORAGE_KEY = 'lody:plugin:inline-attachments:v1';
const LEGACY_PULSE_STORAGE_KEY = 'lody:plugin:pulse:v1';

type BuiltinManifest = ClientCatalogInstallation['dev']['manifest'];
type BuiltinConfigField = NonNullable<BuiltinManifest['config']>[string];
type ClientPreferenceValue = string | number | boolean;
type ClientPreferenceMap = Record<string, ClientPreferenceValue>;

/**
 * Opt-in built-ins stay disabled (`false`) by default even when the user
 * unlocks `Internal extensions`, so enabling the host catalog for core
 * built-ins (`worktrees`, `aqua`) never injects extra shell or composer
 * surfaces until explicitly turned on in Settings → Plugins.
 */
const BUILTIN_DEFAULT_ENABLED: Readonly<Record<string, boolean>> = Object.freeze({
  'inline-attachments': false,
  pulse: false,
  instabox: false,
  'feedback-triage': false,
});

function defaultBuiltinEnabled(pluginId: string): boolean {
  return BUILTIN_DEFAULT_ENABLED[pluginId] ?? true;
}

let overridesByWorkspaceCache: Record<string, Record<string, boolean>> | null = null;
const builtinEnablementListeners = new Set<() => void>();

function readOverridesMap(): Record<string, Record<string, boolean>> {
  if (overridesByWorkspaceCache) return overridesByWorkspaceCache;
  const next: Record<string, Record<string, boolean>> = {};
  try {
    if (typeof localStorage !== 'undefined') {
      const legacyRaw = localStorage.getItem(BUILTIN_CLIENT_PLUGINS_DISABLED_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw) as unknown;
        if (legacyParsed && typeof legacyParsed === 'object' && !Array.isArray(legacyParsed)) {
          for (const [ws, list] of Object.entries(legacyParsed as Record<string, unknown>)) {
            if (Array.isArray(list)) {
              for (const id of list) {
                if (typeof id === 'string' && id.length > 0) {
                  (next[ws] ??= {})[id] = false;
                }
              }
            }
          }
        }
      }
      const raw = localStorage.getItem(BUILTIN_CLIENT_PLUGINS_ENABLEMENT_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [ws, map] of Object.entries(parsed as Record<string, unknown>)) {
            if (map && typeof map === 'object' && !Array.isArray(map)) {
              for (const [id, enabled] of Object.entries(map as Record<string, unknown>)) {
                if (id.length > 0 && typeof enabled === 'boolean') {
                  (next[ws] ??= {})[id] = enabled;
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // Ignore malformed storage and fall back to defaults.
  }
  overridesByWorkspaceCache = next;
  return overridesByWorkspaceCache;
}

function writeOverridesMap(next: Record<string, Record<string, boolean>>): void {
  overridesByWorkspaceCache = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(BUILTIN_CLIENT_PLUGINS_DISABLED_STORAGE_KEY);
      if (Object.keys(next).length === 0) {
        localStorage.removeItem(BUILTIN_CLIENT_PLUGINS_ENABLEMENT_STORAGE_KEY);
      } else {
        localStorage.setItem(BUILTIN_CLIENT_PLUGINS_ENABLEMENT_STORAGE_KEY, JSON.stringify(next));
      }
    }
  } catch {
    // Keep in-memory state when storage is unavailable.
  }
  builtinEnablementListeners.forEach((fn) => fn());
}

export function isBuiltinClientPluginEnabled(workspaceId: string, pluginId: string): boolean {
  const override = readOverridesMap()[workspaceId]?.[pluginId];
  return override ?? defaultBuiltinEnabled(pluginId);
}

export function setBuiltinClientPluginEnabled(
  workspaceId: string,
  pluginId: string,
  enabled: boolean
): void {
  const current = readOverridesMap();
  const prevEffective = current[workspaceId]?.[pluginId] ?? defaultBuiltinEnabled(pluginId);
  if (prevEffective === enabled && current[workspaceId]?.[pluginId] === undefined) return;
  const wsMap = { ...(current[workspaceId] ?? {}) };
  if (enabled === defaultBuiltinEnabled(pluginId)) {
    if (!(pluginId in wsMap)) return;
    delete wsMap[pluginId];
  } else {
    if (wsMap[pluginId] === enabled) return;
    wsMap[pluginId] = enabled;
  }
  const next = { ...current };
  if (Object.keys(wsMap).length === 0) delete next[workspaceId];
  else next[workspaceId] = wsMap;
  writeOverridesMap(next);
}

export function subscribeBuiltinClientPluginEnabled(listener: () => void): () => void {
  builtinEnablementListeners.add(listener);
  return () => {
    builtinEnablementListeners.delete(listener);
  };
}

let clientConfigByWorkspaceCache: Record<string, Record<string, ClientPreferenceMap>> | null = null;
const migratedLegacyConfigKeys = new Set<string>();
const builtinClientConfigListeners = new Set<() => void>();

export function hasBuiltinClientScopedConfig(manifest: BuiltinManifest): boolean {
  return Object.values(manifest.config ?? {}).some(
    (f) => f.type !== 'secret' && f.scope !== 'machine' && f.scope !== 'project'
  );
}

function coerceStoredClientValue(
  field: BuiltinConfigField | undefined,
  rawValue: unknown,
  allowLegacyNumberSelect: boolean
): ClientPreferenceValue | undefined {
  if (!field || field.type === 'secret' || field.scope === 'machine' || field.scope === 'project') {
    return undefined;
  }
  if (field.type === 'boolean') {
    return typeof rawValue === 'boolean' ? rawValue : undefined;
  }
  if (field.type === 'number') {
    return typeof rawValue === 'number' &&
      Number.isFinite(rawValue) &&
      rawValue >= (field.min ?? -Infinity) &&
      rawValue <= (field.max ?? Infinity)
      ? rawValue
      : undefined;
  }
  if (field.type === 'select') {
    const candidate =
      allowLegacyNumberSelect && typeof rawValue === 'number' ? String(rawValue) : rawValue;
    return typeof candidate === 'string' && field.options.some((o) => o.value === candidate)
      ? candidate
      : undefined;
  }
  return typeof rawValue === 'string' && (!field.required || rawValue !== '')
    ? rawValue
    : undefined;
}

function readClientConfigStore(): Record<string, Record<string, ClientPreferenceMap>> {
  if (clientConfigByWorkspaceCache) return clientConfigByWorkspaceCache;
  const next: Record<string, Record<string, ClientPreferenceMap>> = {};
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [ws, plugins] of Object.entries(parsed as Record<string, unknown>)) {
            if (!ws || !plugins || typeof plugins !== 'object' || Array.isArray(plugins)) continue;
            for (const [pluginId, values] of Object.entries(plugins as Record<string, unknown>)) {
              if (!pluginId || !values || typeof values !== 'object' || Array.isArray(values))
                continue;
              const entryValues: ClientPreferenceMap = {};
              for (const [k, v] of Object.entries(values as Record<string, unknown>)) {
                if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                  entryValues[k] = v;
                }
              }
              (next[ws] ??= {})[pluginId] = entryValues;
            }
          }
        }
      }
    }
  } catch {
    // Ignore malformed storage and fall back to defaults.
  }
  clientConfigByWorkspaceCache = next;
  return clientConfigByWorkspaceCache;
}

function persistClientConfigStore(
  next: Record<string, Record<string, ClientPreferenceMap>>,
  notify: boolean
): void {
  clientConfigByWorkspaceCache = next;
  try {
    if (typeof localStorage !== 'undefined') {
      if (Object.keys(next).length === 0) {
        localStorage.removeItem(BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY);
      } else {
        localStorage.setItem(BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY, JSON.stringify(next));
      }
    }
  } catch {
    // Keep in-memory state when storage is unavailable.
  }
  if (notify) {
    builtinClientConfigListeners.forEach((fn) => fn());
  }
}

export function readBuiltinClientPluginConfig(
  workspaceId: string,
  manifest: BuiltinManifest
): Readonly<ClientPreferenceMap> {
  const store = readClientConfigStore();
  const hasWorkspaceRecord = Object.hasOwn(store[workspaceId] ?? {}, manifest.id);
  if (!hasWorkspaceRecord && (manifest.id === 'inline-attachments' || manifest.id === 'pulse')) {
    const migrationKey = `${workspaceId}:${manifest.id}`;
    if (!migratedLegacyConfigKeys.has(migrationKey)) {
      migratedLegacyConfigKeys.add(migrationKey);
      try {
        if (typeof localStorage !== 'undefined') {
          const legacyKey =
            manifest.id === 'inline-attachments'
              ? LEGACY_INLINE_ATTACHMENTS_STORAGE_KEY
              : LEGACY_PULSE_STORAGE_KEY;
          const legacyRaw = localStorage.getItem(legacyKey);
          if (legacyRaw) {
            const parsed = JSON.parse(legacyRaw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const record = parsed as Record<string, unknown>;
              if (
                manifest.id === 'inline-attachments' &&
                record.enabled === false &&
                isBuiltinClientPluginEnabled(workspaceId, 'inline-attachments')
              ) {
                setBuiltinClientPluginEnabled(workspaceId, 'inline-attachments', false);
              }
              const migrated: ClientPreferenceMap = {};
              for (const [key, field] of Object.entries(manifest.config ?? {})) {
                if (!Object.hasOwn(record, key)) continue;
                const coerced = coerceStoredClientValue(field, record[key], true);
                if (coerced !== undefined) {
                  migrated[key] = coerced;
                }
              }
              const nextStore = {
                ...store,
                [workspaceId]: {
                  ...(store[workspaceId] ?? {}),
                  [manifest.id]: migrated,
                },
              };
              persistClientConfigStore(nextStore, false);
            }
          }
        }
      } catch {
        // Ignore malformed legacy storage and fall back to defaults.
      }
    }
  }

  const rawPrefs = readClientConfigStore()[workspaceId]?.[manifest.id] ?? {};
  const sanitized: ClientPreferenceMap = {};
  for (const [key, field] of Object.entries(manifest.config ?? {})) {
    if (!Object.hasOwn(rawPrefs, key)) continue;
    const coerced = coerceStoredClientValue(field, rawPrefs[key], true);
    if (coerced !== undefined) {
      sanitized[key] = coerced;
    }
  }
  return Object.freeze(sanitized);
}

export function writeBuiltinClientPluginConfig(
  workspaceId: string,
  manifest: BuiltinManifest,
  changes: Readonly<Record<string, ClientPreferenceValue | null>>
): Readonly<ClientPreferenceMap> {
  const current: ClientPreferenceMap = { ...readBuiltinClientPluginConfig(workspaceId, manifest) };
  for (const [key, rawValue] of Object.entries(changes)) {
    const field = Object.hasOwn(manifest.config ?? {}, key) ? manifest.config?.[key] : undefined;
    if (
      !field ||
      field.type === 'secret' ||
      field.scope === 'machine' ||
      field.scope === 'project'
    ) {
      throw Error('Invalid client configuration field');
    }
    const isOptionalEmptyClear =
      rawValue === '' && !field.required && (field.type === 'string' || field.type === 'number');
    if (rawValue === null || isOptionalEmptyClear) {
      const hasDefault = 'default' in field && field.default !== undefined;
      if (field.required && !hasDefault) {
        throw Error(`Required configuration cannot be cleared: ${key}`);
      }
      delete current[key];
      continue;
    }
    const validated = coerceStoredClientValue(field, rawValue, false);
    if (validated === undefined) {
      throw Error('Invalid client configuration field');
    }
    current[key] = validated;
  }
  const store = readClientConfigStore();
  const nextStore = {
    ...store,
    [workspaceId]: {
      ...(store[workspaceId] ?? {}),
      [manifest.id]: { ...current },
    },
  };
  persistClientConfigStore(nextStore, true);
  return Object.freeze({ ...current });
}

export function subscribeBuiltinClientPluginConfig(listener: () => void): () => void {
  builtinClientConfigListeners.add(listener);
  return () => {
    builtinClientConfigListeners.delete(listener);
  };
}

export function resetBuiltinClientPluginConfigCache(): void {
  clientConfigByWorkspaceCache = null;
  migratedLegacyConfigKeys.clear();
  builtinClientConfigListeners.forEach((fn) => fn());
}

export function resetBuiltinPluginCachesForTests(): void {
  overridesByWorkspaceCache = null;
  clientConfigByWorkspaceCache = null;
  migratedLegacyConfigKeys.clear();
  builtinEnablementListeners.clear();
  builtinClientConfigListeners.clear();
}

export function builtinClientCatalog(
  workspaceId: string,
  machineId: string,
  registry: (entry: ClientCatalogInstallation) => ClientCatalogInstallation['registry']
): ClientCatalogInstallation[] {
  function builtin(
    manifest: ClientCatalogInstallation['dev']['manifest'],
    contributions: Pick<ClientCatalogInstallation, 'definition' | 'assets'>
  ): ClientCatalogInstallation {
    const clientPreferences = hasBuiltinClientScopedConfig(manifest)
      ? readBuiltinClientPluginConfig(workspaceId, manifest)
      : undefined;
    const enabled = isBuiltinClientPluginEnabled(workspaceId, manifest.id);
    const entry: ClientCatalogInstallation = {
      ...contributions,
      ...(clientPreferences ? { clientPreferences } : {}),
      workspaceId,
      machineId,
      sourceKey: 'workspace',
      pluginId: manifest.id,
      digest: builtinDigest(manifest.id),
      enabled,
      dev: { workspaceId, machineId, manifest, owner: false },
      registry: (...args) => registry(entry)(...args),
    };
    return entry;
  }
  return [
    builtin(
      {
        id: 'instabox',
        version: '0.1.2',
        title: 'InstaBox sandboxes',
        description:
          'Runs Sessions in an InstaBox cloud sandbox: creates the box, wakes it on demand and lets it suspend when idle.',
        author: '@wibus',
        stage: 'internal',
        config: {
          apiKey: {
            type: 'secret',
            label: 'InstaBox API key',
            description: 'A key (ibk_...) with the machines:read and machines:write scopes.',
            required: true,
          },
          registrationToken: {
            type: 'secret',
            label: 'Machine pairing token',
            description:
              'Optional override. Leave empty to pair automatically with the current workspace.',
          },
          templateId: {
            type: 'string',
            scope: 'machine',
            label: 'Template',
            default: 'agent-browser',
          },
          autoSuspendSeconds: {
            type: 'number',
            scope: 'machine',
            label: 'Suspend when idle (seconds)',
            default: 1800,
            min: 300,
            max: 1800,
            step: 60,
          },
          deleteAfterHours: {
            type: 'number',
            scope: 'machine',
            label: 'Delete the sandbox after (hours)',
            default: 12,
            min: 1,
            max: 24,
            step: 1,
          },
          bootstrapCommand: {
            type: 'string',
            scope: 'machine',
            label: 'Bootstrap command',
            description:
              'Runs once in a new sandbox. Empty installs the Lody daemon with the pairing token above.',
          },
          daemonStartCommand: {
            type: 'string',
            scope: 'machine',
            label: 'Daemon start command',
            description:
              'Runs after a wake that could not preserve the paused programs. Empty starts lody daemon in the background.',
          },
        },
      },
      { definition: instabox }
    ),
    builtin(
      {
        id: 'worktrees',
        version: '0.1.0',
        title: 'Worktrees',
        description:
          'Inspect and manage Git worktrees attached to visible Sessions across your projects.',
        author: { name: 'Lody', official: true },
        stage: 'internal',
        permissions: ['sessions.write'],
      },
      { definition: worktrees }
    ),
    builtin(aquaManifest, {}),
    builtin(
      {
        id: 'inline-attachments',
        version: '0.1.0',
        title: 'Inline Attachments',
        description:
          'Position attached images and files inline inside composer paragraphs and interleave them at those positions for the agent.',
        author: '@wibus',
        stage: 'experimental',
        config: {
          autoInsert: {
            type: 'select',
            scope: 'client',
            label: 'Auto-insert at cursor',
            default: 'all',
            options: [
              { value: 'all', label: 'Paste, drop, and + picker' },
              { value: 'paste-and-drop', label: 'Paste and drop only' },
              { value: 'non-empty-only', label: 'Only when composer already has text' },
              { value: 'manual', label: 'Manual only (@ or drag from top)' },
            ],
          },
          chipDetail: {
            type: 'select',
            scope: 'client',
            label: 'Inline chip appearance',
            default: 'smart',
            options: [
              { value: 'smart', label: 'Smart (size only on duplicate names)' },
              { value: 'full', label: 'Full (always show file size)' },
              { value: 'minimal', label: 'Minimal (thumbnail and name only)' },
            ],
          },
          atMenuMode: {
            type: 'select',
            scope: 'client',
            label: 'Recall from @ menu',
            default: 'top-flat',
            options: [
              { value: 'top-flat', label: 'Pin draft attachments at top of @' },
              { value: 'category-only', label: 'Show as Attachments category only' },
            ],
          },
        },
      },
      { definition: inlineAttachments }
    ),
    builtin(
      {
        id: 'pulse',
        version: '0.1.0',
        title: 'Pulse',
        description:
          'Local execution trace waterfalls, live delegation fleet view, and weekly setup diagnostics.',
        author: { name: 'Lody', official: true },
        stage: 'beta',
        permissions: ['sessions.write'],
        config: {
          showSidebarEntry: {
            type: 'boolean',
            scope: 'client',
            label: 'Show Pulse in sidebar',
            default: true,
          },
          showSessionHeaderAction: {
            type: 'boolean',
            scope: 'client',
            label: 'Show Trace button in session header',
            default: true,
          },
          defaultRange: {
            type: 'select',
            scope: 'client',
            label: 'Default recap window',
            default: '7d',
            options: [
              { value: '24h', label: 'Last 24 hours' },
              { value: '7d', label: 'Last 7 days' },
              { value: '30d', label: 'Last 30 days' },
              { value: 'all', label: 'All time' },
            ],
          },
          sampleLimit: {
            type: 'select',
            scope: 'client',
            label: 'Auto-inspected conversations',
            default: '50',
            options: [
              { value: '25', label: '25' },
              { value: '50', label: '50' },
              { value: '100', label: '100' },
            ],
          },
        },
      },
      { definition: pulse }
    ),
    builtin(FEEDBACK_TRIAGE_MANIFEST, { definition: feedbackTriage }),
  ];
}
