import {
  CONNECTOR_PLUGIN_CATALOG,
  mergeConnectorPluginManifests,
  type ConnectorPluginId,
  type ConnectorPluginManifest,
} from '@lody/shared';
import { githubConnectorPlugin } from './github';
import { discordConnectorPlugin } from './plugins/discord';
import { feishuConnectorPlugin } from './plugins/feishu';
import { scheduleConnectorPlugin } from './schedule';
import { validateConnectorSetupKit } from './setup-kit';
import {
  isChannelConnectorPlugin,
  isTriggerConnectorPlugin,
  type AnyConnectorPlugin,
  type AnyTriggerConnectorPlugin,
  type ChannelConnectorPlugin,
} from './types';

export type AnyConnectorPluginRuntime = AnyConnectorPlugin;

export type ConnectorPluginRegistry = ReadonlyMap<ConnectorPluginId, AnyConnectorPlugin>;

const DEFAULT_CONNECTOR_PLUGINS: ReadonlyArray<AnyConnectorPlugin> = [
  feishuConnectorPlugin,
  discordConnectorPlugin,
  scheduleConnectorPlugin,
  githubConnectorPlugin,
];

export function createDefaultConnectorRegistry(
  overrides?: ReadonlyArray<AnyConnectorPlugin>
): ConnectorPluginRegistry {
  const plugins = new Map<ConnectorPluginId, AnyConnectorPlugin>();
  for (const plugin of DEFAULT_CONNECTOR_PLUGINS) {
    if (plugin.setupKit) {
      validateConnectorSetupKit(plugin.pluginId, plugin.setupKit);
    }
    plugins.set(plugin.pluginId, plugin);
  }
  if (overrides) {
    for (const plugin of overrides) {
      if (plugin.setupKit) {
        validateConnectorSetupKit(plugin.pluginId, plugin.setupKit);
      }
      plugins.set(plugin.pluginId, plugin);
    }
  }
  return plugins;
}

export function getChannelPlugin(
  registry: ConnectorPluginRegistry,
  pluginId: ConnectorPluginId
): ChannelConnectorPlugin | undefined {
  const plugin = registry.get(pluginId);
  return isChannelConnectorPlugin(plugin) ? plugin : undefined;
}

export function getTriggerPlugin(
  registry: ConnectorPluginRegistry,
  pluginId: ConnectorPluginId
): AnyTriggerConnectorPlugin | undefined {
  const plugin = registry.get(pluginId);
  return isTriggerConnectorPlugin(plugin) ? plugin : undefined;
}

/** Single-source manifest lookup combining live registered plugins and the static catalog. */
export function resolvePluginManifest(
  registry: ConnectorPluginRegistry,
  pluginId: ConnectorPluginId
): ConnectorPluginManifest | undefined {
  return (
    registry.get(pluginId)?.manifest ??
    CONNECTOR_PLUGIN_CATALOG.find((item) => item.id === pluginId)
  );
}

/**
 * Publishes the effective ordered plugin catalog combining live registered plugin
 * manifests (taking precedence) with static fallback/coming-soon entries.
 */
export function listPluginManifests(registry: ConnectorPluginRegistry): ConnectorPluginManifest[] {
  const primary: ConnectorPluginManifest[] = [];
  for (const plugin of registry.values()) {
    const manifest = resolvePluginManifest(registry, plugin.pluginId);
    if (manifest) primary.push(manifest);
  }
  return [...mergeConnectorPluginManifests(primary, CONNECTOR_PLUGIN_CATALOG)];
}
