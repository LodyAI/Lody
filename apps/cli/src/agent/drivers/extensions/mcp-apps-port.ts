/**
 * Lody MCP Apps proxy extension port (`drivers/extensions/mcp-apps-port.ts`).
 *
 * Forwards `_lody/mcp_apps/*` resource proxy requests over `WireConnectionHandle`.
 */

import type { McpAppsProxyPort } from '@lody/shared/agent-domain';
import type { WireConnectionHandle } from '../protocol-driver';

/** Create an `McpAppsProxyPort` bound to an active `WireConnectionHandle`. */
export const makeLodyMcpAppsPort = (connection: WireConnectionHandle): McpAppsProxyPort => ({
  async callResource(method: string, params: Record<string, unknown>): Promise<unknown> {
    const normalizedMethod = method.startsWith('_') ? method : `_${method}`;
    return await connection.rawRequest(normalizedMethod, params);
  },
});
