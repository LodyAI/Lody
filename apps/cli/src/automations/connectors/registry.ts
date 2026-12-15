import type { ConnectorPluginId, ConnectorTriggerConfig } from '@lody/shared';
import { githubConnectorPlugin } from './github';
import { scheduleConnectorPlugin } from './schedule';
import type { ConnectorPluginRuntime } from './types';
import { webhookConnectorPlugin } from './webhook';

export type AnyConnectorPluginRuntime = ConnectorPluginRuntime<ConnectorTriggerConfig, unknown>;

/**
 * Extensible registry of Bot Connector plugins.
 *
 * New sources (Slack, Linear, Gmail, custom push listeners) register a single
 * `ConnectorPluginRuntime` here and inherit SQLite persistence, deduplication,
 * coalescing, policy enforcement, background context routing, WorkItem tracking,
 * and main-chat receipt emission automatically.
 */
export class ConnectorPluginRegistry {
  private readonly plugins = new Map<ConnectorPluginId, AnyConnectorPluginRuntime>();

  register<TConfig extends ConnectorTriggerConfig, TCursor>(
    plugin: ConnectorPluginRuntime<TConfig, TCursor>
  ): this {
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
    .register(scheduleConnectorPlugin)
    .register(githubConnectorPlugin)
    .register(webhookConnectorPlugin);
}
