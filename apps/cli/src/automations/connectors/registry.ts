import type { BotConnectionConfig, ConnectorPluginId, ConnectorTriggerConfig } from '@lody/shared';
import { feishuConnectorPlugin } from './feishu';
import { githubConnectorPlugin } from './github';
import { scheduleConnectorPlugin } from './schedule';
import type { ConnectorPluginRuntime } from './types';
import { webhookConnectorPlugin } from './webhook';

export type AnyConnectorPluginRuntime = ConnectorPluginRuntime<
  ConnectorTriggerConfig,
  unknown,
  BotConnectionConfig
>;

/**
 * Extensible registry of Bot Connector plugins.
 *
 * Plugins may implement event triggers (`pollDelta` / `startPush`), persistent
 * bidirectional IM connections (`testConnection` / `startConnection` + `ConnectorMessenger`),
 * or both — sharing SQLite persistence, deduplication, identity pairing, isolated contexts,
 * WorkItem tracking, and outbound delivery routing automatically.
 */
export class ConnectorPluginRegistry {
  private readonly plugins = new Map<ConnectorPluginId, AnyConnectorPluginRuntime>();

  register<
    TConfig extends ConnectorTriggerConfig = ConnectorTriggerConfig,
    TCursor = unknown,
    TConnConfig extends BotConnectionConfig = BotConnectionConfig,
  >(plugin: ConnectorPluginRuntime<TConfig, TCursor, TConnConfig>): this {
    this.plugins.set(plugin.pluginId, plugin as unknown as AnyConnectorPluginRuntime);
    return this;
  }

  get(pluginId: ConnectorPluginId): AnyConnectorPluginRuntime | undefined {
    return this.plugins.get(pluginId);
  }

  has(pluginId: ConnectorPluginId): boolean {
    return this.plugins.has(pluginId);
  }

  list(): AnyConnectorPluginRuntime[] {
    return [...this.plugins.values()];
  }
}

export function createDefaultConnectorRegistry(): ConnectorPluginRegistry {
  return new ConnectorPluginRegistry()
    .register(feishuConnectorPlugin)
    .register(scheduleConnectorPlugin)
    .register(githubConnectorPlugin)
    .register(webhookConnectorPlugin);
}
