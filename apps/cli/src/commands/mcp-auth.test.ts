import { describe, expect, it } from 'vitest';
import type { McpAuthenticationResult, WorkspaceMcpServerMeta } from '@lody/shared';
import {
  manualMcpAuthentication,
  runMcpSignIn,
  type McpAuthenticationPort,
  type McpAuthenticationRequest,
  type McpSignInIO,
} from './mcp-auth';

const server: WorkspaceMcpServerMeta = {
  id: 'synthetic' as WorkspaceMcpServerMeta['id'],
  name: 'Synthetic',
  transport: 'http',
  connection: { transport: 'http', url: 'https://resource.example/mcp', authentication: 'local' },
  createdAt: 1,
  updatedAt: 1,
};
const result = (
  status: McpAuthenticationResult['status'],
  extra: Partial<McpAuthenticationResult> = {}
): McpAuthenticationResult => ({
  type: 'mcp/authentication',
  status,
  hasCredentials: status === 'authorized',
  ...extra,
});
const waiting = result('waiting', {
  attemptId: 'attempt-1',
  authorizationUrl: 'https://issuer.example/authorize?state=s1',
});

/** A daemon double: each action answers from its queue; the requests it saw are the boundary. */
function daemon(
  answers: Partial<Record<McpAuthenticationRequest['action'], McpAuthenticationResult[]>>
) {
  const requests: McpAuthenticationRequest[] = [];
  const port: McpAuthenticationPort = {
    request: async (params) => {
      requests.push(params);
      const queue = answers[params.action] ?? [];
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return next ?? result('unknown');
    },
  };
  return { port, requests };
}

/** Terminal double driven by the test: lines and poll ticks are released explicitly. */
function terminal(lines: (string | undefined)[], ticks = 0) {
  const printed: string[] = [];
  let remainingTicks = ticks;
  const io: McpSignInIO = {
    print: (line) => printed.push(line),
    readLine: (signal) =>
      lines.length
        ? Promise.resolve(lines.shift())
        : new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve(undefined), { once: true })
          ),
    sleep: (_ms, signal) =>
      remainingTicks-- > 0
        ? Promise.resolve()
        : new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          ),
  };
  return { io, printed };
}

describe('lody mcp auth login', () => {
  it('finishes a remote sign-in from the address pasted back from another browser', async () => {
    const { port, requests } = daemon({
      authorize: [waiting],
      complete: [result('authorized', { mode: 'oauth' })],
    });
    const { io, printed } = terminal(['  http://127.0.0.1:43123/callback?code=c&state=s1  ']);

    const value = await runMcpSignIn(port, server, io);

    expect(value.status).toBe('authorized');
    expect(printed).toContain('  https://issuer.example/authorize?state=s1');
    expect(requests.map((request) => request.action)).toEqual(['authorize', 'complete']);
    expect(requests[1]).toMatchObject({
      attemptId: 'attempt-1',
      callbackUrl: 'http://127.0.0.1:43123/callback?code=c&state=s1',
    });
  });

  it('finishes without a paste when a browser on this machine reaches the callback', async () => {
    const { port, requests } = daemon({
      authorize: [waiting],
      status: [result('waiting'), result('authorized', { mode: 'oauth' })],
    });
    const { io } = terminal([], 2);

    const value = await runMcpSignIn(port, server, io);

    expect(value.status).toBe('authorized');
    expect(requests.map((request) => request.action)).toEqual(['authorize', 'status', 'status']);
  });

  it('asks again after a pasted address from another sign-in', async () => {
    const { port, requests } = daemon({
      authorize: [waiting],
      complete: [
        result('error', { reason: 'oauth_required' }),
        result('authorized', { mode: 'oauth' }),
      ],
    });
    const { io, printed } = terminal(['state=old', '', 'code=c&state=s1']);

    const value = await runMcpSignIn(port, server, io);

    expect(value.status).toBe('authorized');
    expect(printed.some((line) => line.includes('not this sign-in'))).toBe(true);
    expect(requests.filter((request) => request.action === 'complete')).toHaveLength(2);
  });

  it('cancels the daemon attempt when the user interrupts', async () => {
    const { port, requests } = daemon({ authorize: [waiting] });
    const { io } = terminal([]);
    const interrupt = new AbortController();

    const pending = runMcpSignIn(port, server, io, { signal: interrupt.signal });
    interrupt.abort();

    await expect(pending).rejects.toThrow('cancelled');
    expect(requests.at(-1)).toMatchObject({ action: 'cancel', attemptId: 'attempt-1' });
  });

  it('refuses a non-HTTPS authorization page and cancels the attempt', async () => {
    const { port, requests } = daemon({
      authorize: [{ ...waiting, authorizationUrl: 'http://issuer.example/authorize' }],
    });

    await expect(runMcpSignIn(port, server, terminal([]).io)).rejects.toThrow('not HTTPS');
    expect(requests.at(-1)).toMatchObject({ action: 'cancel', attemptId: 'attempt-1' });
  });
});

describe('lody mcp auth token', () => {
  it('stores HTTP tokens as bearer or a named header and stdio values as environment', () => {
    expect(manualMcpAuthentication(server, 'secret', {})).toEqual({
      mode: 'manual',
      bearerToken: 'secret',
    });
    expect(manualMcpAuthentication(server, 'secret', { header: 'X-Key' })).toEqual({
      mode: 'manual',
      headers: { 'X-Key': 'secret' },
    });
    const stdio: WorkspaceMcpServerMeta = {
      ...server,
      transport: 'stdio',
      connection: { transport: 'stdio', command: 'tool' },
    };
    expect(manualMcpAuthentication(stdio, 'secret', { env: 'TOOL_KEY' })).toEqual({
      mode: 'manual',
      env: { TOOL_KEY: 'secret' },
    });
    expect(() => manualMcpAuthentication(stdio, 'secret', {})).toThrow('--env');
    expect(() => manualMcpAuthentication(server, '', {})).toThrow('No value');
  });
});
