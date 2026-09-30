import { describe, expect, it } from 'vitest';
import type { MachineId, SessionId, SessionMcpAppRequest } from '@lody/shared';
import { createMcpAppHostActions } from '../src/hooks/use-mcp-app-host';

const sessionId = 'session-1' as SessionId;

const createRuntime = (meta: Record<string, unknown> | undefined, agentError?: string) => {
  const routed: Array<{ machineId: MachineId; request: SessionMcpAppRequest }> = [];
  const runtime = {
    repo: { getDocMeta: async () => (meta ? { meta } : undefined) },
    requestSessionMcpApp: async (machineId: MachineId, request: SessionMcpAppRequest) => {
      routed.push({ machineId, request });
      const response = {
        type: 'session/mcp-app_response',
        sessionId: request.sessionId,
        toolCallId: request.toolCallId,
      };
      if (agentError !== undefined) {
        return { ...response, ok: false, code: 'MCP_APP_AGENT_ERROR', error: agentError };
      }
      return { ...response, ok: true, result: { content: [{ type: 'text', text: 'expanded' }] } };
    },
  };
  return { runtime, routed };
};

describe('createMcpAppHostActions', () => {
  it('routes app requests to the session machine as the viewing user', async () => {
    const { runtime, routed } = createRuntime({ machineId: 'machine-1', userId: 'owner' });
    const actions = createMcpAppHostActions(runtime as never, 'viewer');

    const result = await actions.mcpAppCallTool(sessionId, 'call-1', 'expand', { id: 7 });
    expect(result).toEqual({ content: [{ type: 'text', text: 'expanded' }] });
    await actions.mcpAppReadResource(sessionId, 'call-1', 'ui://apps/graph');

    expect(routed).toEqual([
      {
        machineId: 'machine-1',
        request: {
          op: 'tool_call',
          sessionId,
          toolCallId: 'call-1',
          userId: 'viewer',
          name: 'expand',
          arguments: { id: 7 },
        },
      },
      {
        machineId: 'machine-1',
        request: {
          op: 'resource_read',
          sessionId,
          toolCallId: 'call-1',
          userId: 'viewer',
          uri: 'ui://apps/graph',
        },
      },
    ]);
  });

  it('never runs as the session owner while the viewer is unknown', async () => {
    const { runtime, routed } = createRuntime({ machineId: 'machine-1', userId: 'owner' });
    const actions = createMcpAppHostActions(runtime as never, null);

    await expect(actions.mcpAppLoad(sessionId, 'call-1')).rejects.toThrow(
      'The viewing user is unknown.'
    );
    expect(routed).toEqual([]);
  });

  it('rejects a session without a machine before sending anything', async () => {
    const { runtime, routed } = createRuntime({ userId: 'owner' });
    const actions = createMcpAppHostActions(runtime as never, 'viewer');

    await expect(actions.mcpAppLoad(sessionId, 'call-1')).rejects.toThrow(
      'The session has no machine to serve the app.'
    );
    expect(routed).toEqual([]);
  });

  it('rejects with the daemon error message unchanged', async () => {
    const { runtime } = createRuntime({ machineId: 'machine-1' }, 'Tool is not visible to apps');
    const actions = createMcpAppHostActions(runtime as never, 'viewer');

    await expect(actions.mcpAppCallTool(sessionId, 'call-1', 'hidden')).rejects.toThrow(
      'Tool is not visible to apps'
    );
  });
});
