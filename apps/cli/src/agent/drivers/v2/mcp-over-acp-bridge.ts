/**
 * Out-of-process `mcp/message` HTTP bridge (`drivers/v2/mcp-over-acp-bridge.ts`).
 *
 * Bridges ACP v2 `mcp/message` (`type: 'acp'` MCP servers) to the shared out-of-process
 * `lody-mcp-http-host` subprocess over loopback HTTP. Preserves Lody's strict process
 * boundary invariant: zero MCP tool logic or SQLite queries ever execute inside the
 * daemon process.
 */

import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { buildLodyMcpHttpHeaders, type LodyMcpHttpEndpoint } from '@/mcp/lody-mcp-http-protocol';
import { isPlainRecord } from '../shared/wire-codecs';
import type { V2WireConnection } from './v2-driver';

export type LodyMcpHttpSessionContext = Parameters<typeof buildLodyMcpHttpHeaders>[1];

export interface McpOverAcpHttpBridgeOptions {
  readonly name?: string;
  readonly serverId?: string;
  readonly resolveEndpoint: () => LodyMcpHttpEndpoint | null;
  readonly resolveSessionContext: (
    acpSessionId: string | undefined
  ) => LodyMcpHttpSessionContext | null;
  readonly isAcceptedAcpSession?: (acpSessionId: string) => boolean;
  readonly fetchImpl?: typeof fetch;
}

const isMcpClientInfo = (value: unknown): value is v2.McpClientInfo =>
  isPlainRecord(value) && typeof value.name === 'string' && typeof value.version === 'string';

const parseSseBlock = (block: string): Record<string, unknown> | null => {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const rawJson = dataLines.join('\n').trim();
  if (!rawJson) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/** Stream SSE frames incrementally so progress notifications dispatch before HTTP EOF. */
const readSseResponseStream = async (
  response: Response,
  ctx: v2.McpOperationContext
): Promise<Record<string, unknown> | undefined> => {
  let finalMessage: Record<string, unknown> | undefined;

  const handleFrame = async (frame: Record<string, unknown>) => {
    if (typeof frame.method === 'string' && !('id' in frame)) {
      await ctx.notify(frame.method, isPlainRecord(frame.params) ? frame.params : undefined);
    } else if ('result' in frame || 'error' in frame) {
      finalMessage = frame;
    }
  };

  if (!response.body) {
    const rawText = await response.text();
    for (const block of rawText.split(/\r?\n\r?\n/u)) {
      const frame = parseSseBlock(block);
      if (frame) await handleFrame(frame);
    }
    return finalMessage;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      ctx.signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
        const parts = buffer.split(/\r?\n\r?\n/u);
        buffer = parts.pop() ?? '';
        for (const block of parts) {
          const frame = parseSseBlock(block);
          if (frame) await handleFrame(frame);
        }
      }
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim().length > 0) {
          const frame = parseSseBlock(buffer);
          if (frame) await handleFrame(frame);
        }
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /** Stream may already be closed. */
    }
    reader.releaseLock();
  }
  return finalMessage;
};

/**
 * Forward a single validated ACP v2 `McpOperationContext` request to the out-of-process
 * `lody-mcp-http-host` endpoint and translate its JSON-RPC 2.0 response into `v2.McpOutcome`.
 */
export const forwardMcpOperationToHttpHost = async (
  ctx: v2.McpOperationContext,
  options: McpOverAcpHttpBridgeOptions
): Promise<v2.McpOutcome> => {
  const endpoint = options.resolveEndpoint();
  const sessionContext = options.resolveSessionContext(ctx.sessionId);
  if (!endpoint || !sessionContext) {
    throw new Error('Out-of-process Lody MCP HTTP host is unavailable');
  }

  const baseHeaders = buildLodyMcpHttpHeaders(endpoint, sessionContext);
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': ctx.protocolVersion,
    'mcp-method': ctx.method,
  };
  for (const h of baseHeaders) {
    headers[h.name] = h.value;
  }
  if (ctx.method === 'tools/call' && typeof ctx.params?.name === 'string') {
    headers['mcp-name'] = ctx.params.name;
  }

  const rpcRequest = {
    jsonrpc: '2.0' as const,
    id: ctx.requestId,
    method: ctx.method,
    params: v2.withMcpRequestMeta(ctx.params, {
      clientCapabilities: ctx.clientCapabilities,
      ...(isMcpClientInfo(ctx.clientInfo) ? { clientInfo: ctx.clientInfo } : {}),
    }),
  };

  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(endpoint.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(rpcRequest),
    redirect: 'error',
    signal: ctx.signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Out-of-process MCP HTTP host returned HTTP ${response.status}`);
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  let finalMessage: Record<string, unknown> | undefined;
  if (contentType.includes('text/event-stream')) {
    finalMessage = await readSseResponseStream(response, ctx);
  } else {
    const parsed: unknown = JSON.parse(await response.text());
    if (isPlainRecord(parsed)) {
      finalMessage = parsed;
    }
  }

  if (!finalMessage) {
    throw new Error('Out-of-process MCP HTTP host returned no JSON-RPC outcome');
  }

  if ('error' in finalMessage && isPlainRecord(finalMessage.error)) {
    const code = typeof finalMessage.error.code === 'number' ? finalMessage.error.code : -32603;
    const message =
      typeof finalMessage.error.message === 'string'
        ? finalMessage.error.message
        : 'MCP tool error';
    throw new v2.McpProtocolError(
      code,
      message,
      'data' in finalMessage.error ? finalMessage.error.data : undefined
    );
  }

  if ('result' in finalMessage) {
    return { result: finalMessage.result };
  }

  throw new Error('Out-of-process MCP HTTP host returned malformed JSON-RPC response');
};

/**
 * Register the out-of-process Lody MCP server on an ACP v2 connection via `McpOverAcpProvider`.
 */
export const registerOutOfProcessLodyMcpOverAcp = (
  connection: Pick<V2WireConnection, 'registerMcpServer'>,
  options: McpOverAcpHttpBridgeOptions
): v2.McpServerRegistration =>
  connection.registerMcpServer({
    name: options.name ?? 'lody',
    ...(options.serverId ? { serverId: options.serverId } : {}),
    admit: (req) => {
      if (
        req.sessionId !== undefined &&
        options.isAcceptedAcpSession &&
        !options.isAcceptedAcpSession(req.sessionId)
      ) {
        req.rejectSession(`Unrecognized ACP session ${req.sessionId}`);
      }
    },
    handler: (ctx) => forwardMcpOperationToHttpHost(ctx, options),
  });
