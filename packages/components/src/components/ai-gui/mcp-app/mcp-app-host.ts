import { createContext } from 'react';
import type { McpAppToolCall, MessageContent, SessionId } from '@lody/shared';
import type { McpAppHostActions } from '@/hooks/use-mcp-app-host';
import {
  acquireMcpAppFrameColorScheme,
  type McpAppFrameColorSchemeLease,
} from './mcp-app-frame-color-scheme';

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;

/**
 * Electron main serves the sandbox proxy from this dedicated scheme
 * (`apps/electron/src/main/services/mcp-app-sandbox.ts`).
 */
export const MCP_APP_SANDBOX_URL = 'lody-mcp-app://sandbox/';

export type McpAppLoadResult = {
  toolInput: Record<string, unknown>;
  toolResult: Record<string, unknown> | null;
};

/** What a conversation grants MCP App cards: the originating session's agent, and nothing else. */
export type McpAppHost = {
  sandboxUrl: string;
  load: (toolCallId: string) => Promise<McpAppLoadResult>;
  readResource: (toolCallId: string, uri: string) => Promise<{ contents: unknown[] }>;
  callTool: (
    toolCallId: string,
    name: string,
    args: Record<string, unknown> | undefined
  ) => Promise<Record<string, unknown>>;
  /** Held while a frame is mounted; the frame loads once `ready` settles. */
  acquireFrameColorScheme?: () => McpAppFrameColorSchemeLease;
};

/** Scopes the session's Machine RPC actions to one conversation. */
export const createMcpAppHost = (sessionId: SessionId, actions: McpAppHostActions): McpAppHost => ({
  sandboxUrl: MCP_APP_SANDBOX_URL,
  load: async (toolCallId) => {
    const { toolInput, toolResult } = await actions.mcpAppLoad(sessionId, toolCallId);
    return { toolInput, toolResult };
  },
  readResource: (toolCallId, uri) => actions.mcpAppReadResource(sessionId, toolCallId, uri),
  callTool: (toolCallId, name, args) => actions.mcpAppCallTool(sessionId, toolCallId, name, args),
  acquireFrameColorScheme: acquireMcpAppFrameColorScheme,
});

/** Absent (shares, read-only replay, non-Electron hosts) means cards show "App unavailable". */
export const McpAppHostContext = createContext<McpAppHost | null>(null);

/** A failed call has no app to show; it keeps the ordinary tool row. */
export const getRenderableMcpApp = (toolCall: ToolCallMessage): McpAppToolCall | null =>
  toolCall.mcpApp && toolCall.status !== 'failed' ? toolCall.mcpApp : null;

export const humanizeMcpServerName = (server: string): string =>
  server
    .split(/[_\-.\s]+/u)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ') || server;
