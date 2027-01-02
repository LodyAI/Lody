import { createHmac } from 'node:crypto';
import { z } from 'zod';

/**
 * Shared wire contract between the daemon-side supervisor
 * (`lody-mcp-http-server.ts`), the MCP HTTP host subprocess
 * (`lody-mcp-http-host.ts`), and the ACP client config builder
 * (`agent-client.ts`). Deliberately import-light: the daemon must be able to
 * build MCP server entries without pulling in the MCP tool module.
 */

export interface LodyMcpHttpEndpoint {
  url: string;
  token: string;
}

export const MCP_HTTP_SESSION_ID_HEADER = 'x-lody-mcp-session-id';
export const MCP_HTTP_WORKSPACE_ID_HEADER = 'x-lody-mcp-workspace-id';
export const MCP_HTTP_MACHINE_ID_HEADER = 'x-lody-mcp-machine-id';
// Base64url-encoded: workdir paths are arbitrary UTF-8, HTTP headers are not.
export const MCP_HTTP_WORKDIR_B64_HEADER = 'x-lody-mcp-workdir-b64';
export const MCP_HTTP_BOT_HEADER = 'x-lody-mcp-bot';
export const MCP_HTTP_MEMORY_HEADER = 'x-lody-mcp-memory';

/**
 * Controls which Bot-specific MCP tools are exposed to a session:
 * - `'none'` / `undefined`: ordinary session (no `lody_bot_*` tools)
 * - `'owner_primary'`: interactive owner Primary Bot chat (all `lody_bot_*` tools, including `lody_bot_manage` and `lody_bot_request`)
 * - `'owner_specialist'`: interactive owner Specialist Bot chat (all `lody_bot_*` tools except `lody_bot_request`)
 * - `'member'`: teammate turn inside a shared Team Bot conversation (omits owner-only `lody_bot_trigger`, `lody_bot_connector`, `lody_bot_manage`, and `lody_bot_request`)
 * - `'trigger'`: lean headless trigger context (`lody_bot_send_message`, `lody_bot_stop`, `lody_bot_inbox`, `lody_bot_promise`)
 * - `'channel'`: persistent external IM channel context (`lody_bot_send_message`, `lody_bot_stop`, `lody_bot_inbox`, `lody_bot_promise` + standard delegation/session tools)
 * - `'bot_child'`: execution child session started by or handed over to a Bot (`lody_bot_inbox` only; writes act on the owning Bot's Inbox and echo to the parent Bot)
 * - `'collab_request'`: isolated read-only context for an owner-approved cross-member request (read-only lookup tools only; zero delegation/mutation tools)
 */
export type BotToolsExposure =
  | 'none'
  | 'owner_primary'
  | 'owner_specialist'
  | 'member'
  | 'trigger'
  | 'channel'
  | 'bot_child'
  | 'collab_request';

export function encodeBotToolsHeaderValue(botTools?: BotToolsExposure): string | undefined {
  if (!botTools || botTools === 'none') return undefined;
  return botTools;
}

export function decodeBotToolsHeaderValue(raw: string | null | undefined): BotToolsExposure {
  switch (raw) {
    case 'owner_primary':
    case 'owner_specialist':
    case 'member':
    case 'trigger':
    case 'channel':
    case 'bot_child':
    case 'collab_request':
      return raw;
    default:
      return 'none';
  }
}

export function encodeMemoryToolsHeaderValue(enabled?: boolean): string | undefined {
  return enabled ? '1' : undefined;
}

export function decodeMemoryToolsHeaderValue(raw: string | null | undefined): boolean {
  return raw === '1';
}

/** Env vars the supervisor passes to the host subprocess. The token lives in
 * the child environment (owner-readable only), never on its command line. */
export const MCP_HTTP_TOKEN_ENV = 'LODY_MCP_HTTP_TOKEN';
export const MCP_HTTP_PREFERRED_PORT_ENV = 'LODY_MCP_HTTP_PREFERRED_PORT';

/** One JSON line written by the host on its handshake fd once listening. */
export const McpHttpHostHandshakeSchema = z.object({
  type: z.literal('lody-mcp-http-listening'),
  port: z.number().int().positive(),
});
export type McpHttpHostHandshake = z.infer<typeof McpHttpHostHandshakeSchema>;

/** Prefix marking an HMAC session-bound MCP HTTP bearer token. */
export const MCP_HTTP_SESSION_TOKEN_PREFIX = 'lody-mcp-s1.';

export interface LodyMcpHttpSessionTokenContext {
  sessionId: string;
  workspaceId: string;
  machineId: string;
  workdir: string;
  botTools?: BotToolsExposure;
  memoryTools?: boolean;
}

/**
 * Derives a session-bound bearer token from the daemon's master host token so
 * an agent or tool subprocess inside Session A never holds the master token and
 * cannot spoof `x-lody-mcp-session-id` (or workspace/machine/workdir/exposure) for Session B.
 */
export const deriveLodyMcpHttpSessionToken = (
  hostToken: string,
  context: LodyMcpHttpSessionTokenContext
): string => {
  const workdirB64 = Buffer.from(context.workdir, 'utf8').toString('base64url');
  const botHeaderValue = encodeBotToolsHeaderValue(context.botTools) ?? '';
  const memoryHeaderValue = encodeMemoryToolsHeaderValue(context.memoryTools) ?? '';
  const mac = createHmac('sha256', hostToken)
    .update(
      `lody-mcp-http-session-v1\0${context.sessionId}\0${context.workspaceId}\0${context.machineId}\0${workdirB64}\0${botHeaderValue}\0${memoryHeaderValue}`,
      'utf8'
    )
    .digest('base64url');
  return `${MCP_HTTP_SESSION_TOKEN_PREFIX}${mac}`;
};

/** Header set for one session's MCP server entry (ACP `HttpHeader` shape). */
export const buildLodyMcpHttpHeaders = (
  endpoint: LodyMcpHttpEndpoint,
  context: LodyMcpHttpSessionTokenContext
): Array<{ name: string; value: string }> => {
  const botHeaderValue = encodeBotToolsHeaderValue(context.botTools);
  const memoryHeaderValue = encodeMemoryToolsHeaderValue(context.memoryTools);
  return [
    {
      name: 'Authorization',
      value: `Bearer ${deriveLodyMcpHttpSessionToken(endpoint.token, context)}`,
    },
    { name: MCP_HTTP_SESSION_ID_HEADER, value: context.sessionId },
    { name: MCP_HTTP_WORKSPACE_ID_HEADER, value: context.workspaceId },
    { name: MCP_HTTP_MACHINE_ID_HEADER, value: context.machineId },
    {
      name: MCP_HTTP_WORKDIR_B64_HEADER,
      value: Buffer.from(context.workdir, 'utf8').toString('base64url'),
    },
    ...(botHeaderValue ? [{ name: MCP_HTTP_BOT_HEADER, value: botHeaderValue }] : []),
    ...(memoryHeaderValue ? [{ name: MCP_HTTP_MEMORY_HEADER, value: memoryHeaderValue }] : []),
  ];
};
