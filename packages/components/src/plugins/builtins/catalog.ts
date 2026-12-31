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
      digest: builtinDigest(manifest.id),
      enabled: isBuiltinClientPluginEnabled(workspaceId, manifest.id),
      dev: { workspaceId, machineId, manifest, owner: false },
      readProject: () => ({}),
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
      },
      { definition: pulse }
    ),
    builtin(
      {
        id: 'feedback-triage',
        version: '0.1.0',
        title: 'Feedback Triage',
        description:
          'Swipeable triage deck for Agent-analyzed GitHub issues, pull requests, and Lody MCP feedback, with injected MCP card tools and customizable Agent actions.',
        author: { name: 'Lody', official: true },
        stage: 'internal',
        permissions: ['sessions.write'],
        skills: ['feedback-triage'],
      },
      { definition: feedbackTriage }
    ),
  ];
}
