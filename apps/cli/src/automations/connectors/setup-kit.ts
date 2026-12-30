import {
  CONNECTOR_PLUGIN_CATALOG,
  createDefaultBotChannelSettings,
  formatConnectorTriggerSummary,
  getBotConnectionBoundIdentityCount,
  type BotChannelGroupSessionScope,
  type BotChannelSettings,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionRuntimeStatus,
  type BotConnectionState,
  type BotTriggerDoc,
  type ConnectorPluginId,
  type ConnectorPluginStatus,
} from '@lody/shared';
import type { ConnectorPluginRegistry } from './registry';
import {
  isChannelConnectorPlugin,
  type AnyConnectorPlugin,
  type ChannelConnectorPlugin,
  type ConnectorSetupCardStep,
  type ConnectorSetupKit,
} from './types';

export const CONNECTOR_SETUP_SKILL_URI = 'skill://lody-connectors/SKILL.md';

export function connectorPluginSkillReferencePath(pluginId: ConnectorPluginId): string {
  return `references/${pluginId}/skill.md`;
}

export function connectorPluginSkillReferenceUri(pluginId: ConnectorPluginId): string {
  return `skill://lody-connectors/${connectorPluginSkillReferencePath(pluginId)}`;
}

export interface ConnectorSetupRenderGroup {
  readonly chatId: string;
  readonly title: string;
  readonly allowed: boolean;
}

export interface ConnectorSetupRenderTrigger {
  readonly id: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly summary: string;
}

/**
 * Strictly non-secret render context for bidirectional channel connectors (e.g. Discord, Feishu).
 * Secret keys declared on `manifest.channelUi.secretFields` and `plugin.requiredSecretKeys`
 * are excluded by construction, and `knownGroups` is strictly scoped to `connectionId` (empty when unconnected).
 */
export interface ChannelConnectorSetupRenderContext {
  readonly pluginKind: 'channel';
  readonly pluginId: ConnectorPluginId;
  readonly displayName: string;
  readonly connected: boolean;
  readonly connectionId: string | null;
  readonly remoteBotId: string | null;
  readonly remoteBotName: string | null;
  readonly state: BotConnectionState | 'not_configured';
  readonly lastError: string | null;
  readonly settings: Readonly<Record<string, string | number | boolean>>;
  readonly channel: BotChannelSettings;
  readonly supportsThreads: boolean;
  readonly defaultGroupSessionScope: BotChannelGroupSessionScope;
  readonly setupStepCodes: ReadonlyArray<readonly string[]>;
  readonly boundIdentityCount: number;
  readonly pendingPairingsCount: number;
  readonly knownGroups: readonly ConnectorSetupRenderGroup[];
  readonly targetBotId?: string;
  readonly targetBotName?: string;
}

/**
 * Strictly non-secret render context for poll/hybrid trigger connectors (e.g. GitHub).
 */
export interface TriggerConnectorSetupRenderContext {
  readonly pluginKind: 'trigger';
  readonly pluginId: ConnectorPluginId;
  readonly displayName: string;
  readonly connected: boolean;
  readonly authStatus: ConnectorPluginStatus['status'] | null;
  readonly authSource: string | null;
  readonly suggestedRepos: readonly string[];
  readonly existingTriggers: readonly ConnectorSetupRenderTrigger[];
  readonly targetBotId?: string;
  readonly targetBotName?: string;
}

export type ConnectorSetupRenderContext =
  | ChannelConnectorSetupRenderContext
  | TriggerConnectorSetupRenderContext;

export interface ConnectorSetupCatalogEntry {
  readonly pluginId: ConnectorPluginId;
  readonly displayName: string;
  readonly kind: AnyConnectorPlugin['kind'];
  readonly status: 'available' | 'coming_soon';
  readonly skillReferenceUri: string | null;
  readonly steps: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly summary: string;
  }>;
}

const STEP_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const SAFE_REFERENCE_PATH_PATTERN = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const FENCE_BREAKER_PATTERN = /```/;

/**
 * Validates a plugin's `ConnectorSetupKit` eagerly at construction/registration time so
 * duplicate step IDs, empty templates, fence breakers, and invalid reference paths fail fast.
 */
export function validateConnectorSetupKit(
  pluginId: ConnectorPluginId,
  kit: ConnectorSetupKit
): void {
  if (!kit.skillMarkdown.trim()) {
    throw new Error(`Connector plugin "${pluginId}" setupKit requires non-empty skillMarkdown`);
  }
  if (kit.steps.length === 0) {
    throw new Error(`Connector plugin "${pluginId}" setupKit requires at least one setup step`);
  }
  const seenStepIds = new Set<string>();
  for (const step of kit.steps) {
    if (!STEP_ID_PATTERN.test(step.id)) {
      throw new Error(`Connector plugin "${pluginId}" has invalid setup step id "${step.id}"`);
    }
    if (seenStepIds.has(step.id)) {
      throw new Error(
        `Connector plugin "${pluginId}" defines duplicate setup step id "${step.id}"`
      );
    }
    seenStepIds.add(step.id);
    if (!step.title.trim() || !step.summary.trim()) {
      throw new Error(
        `Connector plugin "${pluginId}" setup step "${step.id}" requires non-empty title and summary`
      );
    }
    const body = step.genuiTemplate.trim();
    if (!body) {
      throw new Error(
        `Connector plugin "${pluginId}" setup step "${step.id}" has an empty GenUI template`
      );
    }
    if (FENCE_BREAKER_PATTERN.test(body)) {
      throw new Error(
        `Connector plugin "${pluginId}" setup step "${step.id}" template must not contain triple backticks`
      );
    }
  }
  if (kit.references) {
    for (const [name, text] of Object.entries(kit.references)) {
      if (
        name === 'skill.md' ||
        !SAFE_REFERENCE_PATH_PATTERN.test(name) ||
        name.split('/').some((part) => part === '.' || part === '..')
      ) {
        throw new Error(
          `Connector plugin "${pluginId}" has invalid setupKit reference path "${name}"`
        );
      }
      if (!text.trim()) {
        throw new Error(`Connector plugin "${pluginId}" setupKit reference "${name}" is empty`);
      }
    }
  }
}

export function defineConnectorSetupKit(
  pluginId: ConnectorPluginId,
  kit: ConnectorSetupKit
): ConnectorSetupKit {
  validateConnectorSetupKit(pluginId, kit);
  return kit;
}

function sanitizeNonSecretSettings(
  plugin: ChannelConnectorPlugin,
  rawSettings: Readonly<Record<string, string | number | boolean>> | undefined
): Record<string, string | number | boolean> {
  if (!rawSettings) return {};
  const secretKeys = new Set<string>([
    ...plugin.requiredSecretKeys,
    ...(plugin.manifest?.channelUi?.secretFields.map((f) => f.key) ?? []),
  ]);
  const declaredConfigKeys = plugin.manifest?.channelUi
    ? new Set(plugin.manifest.channelUi.configFields.map((f) => f.key))
    : null;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(rawSettings)) {
    if (secretKeys.has(key)) continue;
    if (declaredConfigKeys && !declaredConfigKeys.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function buildConnectorSetupRenderContext(args: {
  readonly plugin: AnyConnectorPlugin;
  readonly connection?: BotConnectionDoc;
  readonly runtimeStatus?: BotConnectionRuntimeStatus;
  readonly pluginStatus?: ConnectorPluginStatus;
  readonly triggers?: readonly BotTriggerDoc[];
  readonly pendingPairingsCount?: number;
  readonly knownGroups?: readonly BotConnectionGroupSummary[];
  readonly targetBotId?: string;
  readonly targetBotName?: string;
}): ConnectorSetupRenderContext {
  const { plugin, connection, runtimeStatus, pluginStatus } = args;
  const targetBotFields = {
    ...(args.targetBotId ? { targetBotId: args.targetBotId } : {}),
    ...(args.targetBotName ? { targetBotName: args.targetBotName } : {}),
  };

  if (!isChannelConnectorPlugin(plugin)) {
    const suggestedRepos = (pluginStatus?.hints?.suggestedRepos ?? []).slice(0, 32);
    const existingTriggers: ConnectorSetupRenderTrigger[] = (args.triggers ?? [])
      .filter((item) => item.pluginId === plugin.pluginId)
      .slice(0, 32)
      .map((item) => ({
        id: item.id,
        title: item.title,
        enabled: item.enabled,
        summary: item.config
          ? formatConnectorTriggerSummary(item.config)
          : (item.summary ?? item.title),
      }));

    return {
      pluginKind: 'trigger',
      pluginId: plugin.pluginId,
      displayName: plugin.displayName,
      connected: pluginStatus?.status === 'connected' || pluginStatus?.status === 'local_cli',
      authStatus: pluginStatus?.status ?? null,
      authSource: pluginStatus?.source ?? null,
      suggestedRepos,
      existingTriggers,
      ...targetBotFields,
    };
  }

  const channelUi = plugin.manifest?.channelUi;
  const defaultGroupSessionScope = channelUi?.defaultGroupSessionScope ?? 'per_chat';
  const supportsThreads = Boolean(channelUi?.supportsThreads);
  const channel = connection?.config.channel
    ? {
        ...connection.config.channel,
        allowedGroupIds: [...connection.config.channel.allowedGroupIds],
      }
    : createDefaultBotChannelSettings({
        enableGroupAt: channelUi?.defaultEnableGroupAt ?? false,
        groupSessionScope: defaultGroupSessionScope,
      });
  const allowedSet = new Set(channel.allowedGroupIds);
  // Strictly scope knownGroups to the target connection; never leak groups from other plugins/connections.
  const groups: ConnectorSetupRenderGroup[] = connection
    ? (args.knownGroups ?? [])
        .filter((group) => group.connectionId === connection.id)
        .slice(0, 50)
        .map((group) => ({
          chatId: group.chatId,
          title: group.title || group.chatId,
          allowed: allowedSet.has(group.chatId),
        }))
    : [];

  const state: BotConnectionState | 'not_configured' = !connection
    ? 'not_configured'
    : (runtimeStatus?.state ?? (connection.enabled ? 'disconnected' : 'paused'));

  return {
    pluginKind: 'channel',
    pluginId: plugin.pluginId,
    displayName: plugin.displayName,
    connected: Boolean(connection),
    connectionId: connection?.id ?? null,
    remoteBotId: connection?.remoteBotId ?? null,
    remoteBotName: connection?.remoteBotName ?? null,
    state,
    lastError: runtimeStatus?.lastError ?? connection?.lastError ?? null,
    settings: sanitizeNonSecretSettings(plugin, connection?.config.settings),
    channel,
    supportsThreads,
    defaultGroupSessionScope,
    setupStepCodes: (channelUi?.setupSteps ?? []).map((step) => [...(step.codes ?? [])]),
    boundIdentityCount: connection ? getBotConnectionBoundIdentityCount(connection) : 0,
    pendingPairingsCount: args.pendingPairingsCount ?? 0,
    knownGroups: groups,
    ...targetBotFields,
  };
}

/**
 * Serializes a JSON literal safe to embed inside a JS prelude and Markdown `genui` fence.
 * Escapes `<`, `>`, `\u2028`, `\u2029`, and backticks so untrusted group titles or error
 * strings can never break out of the fenced `genui` block.
 */
function serializeSafeGenuiJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/`/g, '\\u0060')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderConnectorSetupStepGenui(
  step: ConnectorSetupCardStep,
  ctx: ConnectorSetupRenderContext
): string {
  const body = step.genuiTemplate.trim();
  if (!body) {
    throw new Error(`Connector setup step "${step.id}" has an empty GenUI template`);
  }
  if (FENCE_BREAKER_PATTERN.test(body)) {
    throw new Error(`Connector setup step "${step.id}" template must not contain triple backticks`);
  }
  const prelude = `const CTX = ${serializeSafeGenuiJson(ctx)};`;
  return `\`\`\`genui\n${prelude}\n${body}\n\`\`\``;
}

export function getConnectorSetupStep(
  plugin: AnyConnectorPlugin,
  stepId: string
): ConnectorSetupCardStep | undefined {
  return plugin.setupKit?.steps.find((step) => step.id === stepId);
}

export function listConnectorSetupCatalogEntries(
  registry: ConnectorPluginRegistry
): ConnectorSetupCatalogEntry[] {
  const entries: ConnectorSetupCatalogEntry[] = [];
  for (const plugin of registry.values()) {
    const setupKit = plugin.setupKit;
    entries.push({
      pluginId: plugin.pluginId,
      displayName: plugin.displayName,
      kind: plugin.kind,
      status:
        plugin.manifest?.status ??
        CONNECTOR_PLUGIN_CATALOG.find((m) => m.id === plugin.pluginId)?.status ??
        'available',
      skillReferenceUri: setupKit ? connectorPluginSkillReferenceUri(plugin.pluginId) : null,
      steps: (setupKit?.steps ?? []).map(({ id, title, summary }) => ({
        id,
        title,
        summary,
      })),
    });
  }
  return entries;
}
