import type { BotConnectionConfig, ConnectorPluginId, ConnectorTriggerConfig } from '@lody/shared';
import { feishuConnectorPlugin } from './feishu';
import { githubConnectorPlugin } from './github';
import { scheduleConnectorPlugin } from './schedule';
import type { ConnectorPluginRuntime } from './types';

export type AnyConnectorPluginRuntime = ConnectorPluginRuntime<
  ConnectorTriggerConfig,
  unknown,
  BotConnectionConfig
>;

export type ConnectorPluginRegistry = ReadonlyMap<ConnectorPluginId, AnyConnectorPluginRuntime>;

const DEFAULT_CONNECTOR_PLUGINS: ReadonlyArray<AnyConnectorPluginRuntime> = [
  feishuConnectorPlugin as unknown as AnyConnectorPluginRuntime,
  scheduleConnectorPlugin as unknown as AnyConnectorPluginRuntime,
  githubConnectorPlugin as unknown as AnyConnectorPluginRuntime,
];

export function createDefaultConnectorRegistry(
  overrides?: ReadonlyArray<AnyConnectorPluginRuntime>
): ConnectorPluginRegistry {
  const plugins = new Map<ConnectorPluginId, AnyConnectorPluginRuntime>();
  for (const plugin of DEFAULT_CONNECTOR_PLUGINS) {
    plugins.set(plugin.pluginId, plugin);
  }
  if (overrides) {
    for (const plugin of overrides) {
      plugins.set(plugin.pluginId, plugin);
    }
  }
  return plugins;
}
