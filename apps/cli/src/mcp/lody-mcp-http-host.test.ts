import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ProcessHandleLegacy } from '@lody/shared/node/process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@/utils/logger';
import * as scheduleCommands from '@/lib/schedules/schedule-command-client';
import { __lodyMcpServerInternals } from './lody-mcp-server';
import { createMcpHttpServer, runLodyMcpHttpHost } from './lody-mcp-http-host';
import {
  getLodyMcpHttpEndpoint,
  McpHttpHostSupervisor,
  startLodyMcpHttpServer,
  stopLodyMcpHttpServer,
} from './lody-mcp-http-server';
import {
  buildLodyMcpHttpHeaders,
  MCP_HTTP_MACHINE_ID_HEADER,
  MCP_HTTP_SESSION_ID_HEADER,
  MCP_HTTP_TOKEN_ENV,
  MCP_HTTP_WORKDIR_B64_HEADER,
  MCP_HTTP_WORKSPACE_ID_HEADER,
} from './lody-mcp-http-protocol';

/**
 * Wire-level contract of the MCP HTTP host, driven the way Grok's Rust `rmcp`
 * client drives it. That client reports a never-completing response as a
 * transport failure rather than as an MCP error, so every request must reach a
 * terminated response — including the ones the host refuses to serve.
 */

const TOKEN = 'test-token-0123456789abcdef';

const NOOP_LOGGER: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => NOOP_LOGGER,
  close: async () => {},
};

/** Grok/rmcp sends both media types on every request. */
const ACCEPT = 'application/json, text/event-stream';

const sessionContextHeaders = (): Record<string, string> => ({
  [MCP_HTTP_SESSION_ID_HEADER]: 'session-under-test',
  [MCP_HTTP_WORKSPACE_ID_HEADER]: 'workspace-under-test',
  [MCP_HTTP_MACHINE_ID_HEADER]: 'machine-under-test',
  [MCP_HTTP_WORKDIR_B64_HEADER]: Buffer.from('/tmp/workdir', 'utf8').toString('base64url'),
});

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'rmcp-like', version: '0.1.0' },
  },
});

const modernRequest = (id: number, method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('MCP HTTP host wire behavior', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = createMcpHttpServer(TOKEN, NOOP_LOGGER);
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          reject(new Error('did not bind a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    vi.restoreAllMocks();
  });

  const callTool = (
    version: string,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    abort?: AbortSignal
  ) => {
    const params = { name, arguments: args };
    return fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        'mcp-protocol-version': version,
        'mcp-method': 'tools/call',
        'mcp-name': name,
        ...sessionContextHeaders(),
        [MCP_HTTP_SESSION_ID_HEADER]: sessionId,
        [MCP_HTTP_WORKSPACE_ID_HEADER]: `workspace-${sessionId}`,
        [MCP_HTTP_MACHINE_ID_HEADER]: `machine-${sessionId}`,
        [MCP_HTTP_WORKDIR_B64_HEADER]: Buffer.from(`/tmp/${sessionId}`).toString('base64url'),
      },
      body:
        version === '2026-07-28'
          ? modernRequest(10, 'tools/call', params)
          : JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params }),
      signal: abort,
    });
  };

  it.each([undefined, '/synthetic/explicit.sock'])(
    'accepts HTTP MCP context without daemon metadata on Windows (override=%s)',
    async (override) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-mcp-http-direct-'));
      vi.stubEnv('LODY_DATA_DIR', directory);
      vi.stubEnv('LODY_MCP_SOCKET_PATH', override ?? '');
      try {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        vi.spyOn(scheduleCommands, 'sendDaemonScheduleCommand').mockImplementation(async () => ({
          context: __lodyMcpServerInternals.getSessionContext(),
        }));
        const response = await callTool('2026-07-28', 'session-direct', 'lody_catalog', {
          action: 'schedules',
        });
        expect(response.status).toBe(200);
        const payload = await response.json();
        expect(payload.result.isError).not.toBe(true);
        const result = JSON.parse(payload.result.content[0].text);
        expect(result.context.sessionId).toBe('session-direct');
        expect(result.context.localControlSocketPath).toBe(override);
      } finally {
        if (descriptor) Object.defineProperty(process, 'platform', descriptor);
        vi.unstubAllEnvs();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each(['2025-06-18', '2026-07-28'])(
    'isolates concurrent contexts and survives an aborted %s request',
    async (version) => {
      const startedA = signal();
      const startedB = signal();
      const releaseA = signal();
      const releaseB = signal();
      const finishedA = signal();
      vi.spyOn(scheduleCommands, 'sendDaemonScheduleCommand').mockImplementation(
        async (command, target) => {
          const before = __lodyMcpServerInternals.getSessionContext();
          if (target.requesterSessionId === 'session-a') {
            startedA.resolve();
            await releaseA.promise;
            finishedA.resolve();
          } else if (target.requesterSessionId === 'session-b') {
            startedB.resolve();
            await releaseB.promise;
          }
          return { command, target, before, after: __lodyMcpServerInternals.getSessionContext() };
        }
      );
      const abort = new AbortController();
      const requestA = callTool(
        version,
        'session-a',
        'lody_catalog',
        { action: 'schedules' },
        abort.signal
      );
      // Observe rejection immediately so an abort never becomes unhandled.
      const aborted = expect(requestA).rejects.toMatchObject({ name: 'AbortError' });
      try {
        await startedA.promise;
        const requestB = callTool(version, 'session-b', 'lody_catalog', {
          action: 'schedules',
          arguments: { query: 'second' },
        });
        await startedB.promise;
        abort.abort();
        await aborted;
        // Request close does not establish completion of uncooperative raw work.
        releaseA.resolve();
        await finishedA.promise;
        releaseB.resolve();
        const response = await requestB;
        expect(response.status).toBe(200);
        const payload = await response.json();
        expect(payload.result.isError).not.toBe(true);
        const context = {
          sessionId: 'session-b',
          workspaceId: 'workspace-session-b',
          machineId: 'machine-session-b',
          workdir: '/tmp/session-b',
        };
        expect(JSON.parse(payload.result.content[0].text)).toMatchObject({
          command: { action: 'list', query: 'second', limit: 30 },
          target: {
            requesterSessionId: 'session-b',
            workspaceId: context.workspaceId,
            machineId: context.machineId,
          },
          before: context,
          after: context,
        });
        const next = await callTool(version, 'session-c', 'lody_schedule', {
          action: 'propose',
          arguments: {
            requestId: 'proposal-c',
            title: '  Trimmed title  ',
            prompt: 'Synthetic task',
            rule: { kind: 'manual' },
          },
        });
        const nextPayload = await next.json();
        expect(nextPayload.result.isError).not.toBe(true);
        expect(JSON.parse(nextPayload.result.content[0].text)).toMatchObject({
          command: { action: 'propose', title: 'Trimmed title', rule: { kind: 'manual' } },
          before: { sessionId: 'session-c' },
          after: { sessionId: 'session-c' },
        });
        const edit = await callTool(version, 'session-c', 'lody_schedule', {
          action: 'propose_edit',
          arguments: { scheduleId: 'schedule-c', requestId: 'edit-c', prompt: 'Revised task' },
        });
        expect(JSON.parse((await edit.json()).result.content[0].text)).toMatchObject({
          command: {
            action: 'propose_edit',
            scheduleId: 'schedule-c',
            requestId: 'edit-c',
            patch: { prompt: 'Revised task' },
          },
        });
      } finally {
        abort.abort();
        releaseA.resolve();
        releaseB.resolve();
        await aborted;
      }
    }
  );

  it.each(['2025-06-18', '2026-07-28'])(
    'retains shared schema validation on the %s wire',
    async (version) => {
      const cases: [string, Record<string, unknown>][] = [
        ['lody_catalog', { action: 'schedules', arguments: { limit: 0 } }],
        ['lody_catalog', { action: 'schedules', arguments: { scheduleId: 'bad/id' } }],
        ['lody_schedule', { action: 'pause', arguments: { scheduleId: 'valid', requestId: '' } }],
        [
          'lody_schedule',
          {
            action: 'propose_edit',
            arguments: {
              scheduleId: 'valid',
              requestId: 'valid',
              destination: { kind: 'own_session' },
            },
          },
        ],
        [
          'lody_schedule',
          {
            action: 'propose',
            arguments: {
              requestId: 'valid',
              title: '   ',
              prompt: 'task',
              rule: { kind: 'manual' },
            },
          },
        ],
        ['lody_catalog', { action: 'agent_configs', arguments: { id: '  ' } }],
        ['lody_catalog', { action: 'agent_roles', arguments: { id: 'valid', unexpected: true } }],
        [
          'lody_session_manage',
          {
            action: 'share',
            arguments: { requestId: 'valid', purpose: 'share', workspaceId: 'other' },
          },
        ],
        ['lody_operation', { action: 'batch', arguments: { batchId: 'not-a-uuid' } }],
      ];
      for (const [name, args] of cases) {
        const response = await callTool(version, 'validation-session', name, args);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          result: {
            isError: true,
            content: [
              expect.objectContaining({
                type: 'text',
                text: expect.stringContaining('Input validation error'),
              }),
            ],
          },
        });
      }
    }
  );

  it('answers a Grok-shaped initialize with a JSON-RPC result', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        ...sessionContextHeaders(),
      },
      body: INITIALIZE_BODY,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const payload = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result?: { serverInfo?: { name?: string } };
      error?: unknown;
    };
    expect(payload.error).toBeUndefined();
    expect(payload.jsonrpc).toBe('2.0');
    expect(payload.id).toBe(1);
    expect(payload.result?.serverInfo?.name).toBe('lody');
  });

  it('discovers the modern revision and lists tools without initialize', async () => {
    const headers = {
      accept: ACCEPT,
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      'mcp-protocol-version': '2026-07-28',
      ...sessionContextHeaders(),
    };
    const discover = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'mcp-method': 'server/discover' },
      body: modernRequest(1, 'server/discover'),
    });
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({
      id: 1,
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
      },
    });

    const list = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'mcp-method': 'tools/list' },
      body: modernRequest(2, 'tools/list'),
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      result: {
        resultType: 'complete',
        tools: expect.arrayContaining([expect.objectContaining({ name: 'lody_feedback' })]),
      },
    });
  });

  it.each(['2025-06-18', '2025-11-25'])(
    'keeps %s tool results in the legacy wire shape',
    async (version) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          accept: ACCEPT,
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN}`,
          'mcp-protocol-version': version,
          ...sessionContextHeaders(),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({
        result: {
          tools: expect.arrayContaining([expect.objectContaining({ name: 'lody_feedback' })]),
        },
      });
      expect(payload.result).not.toHaveProperty('resultType');
    }
  );

  it('returns a modern tool validation error without executing the tool', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'lody_feedback',
        ...sessionContextHeaders(),
      },
      body: modernRequest(5, 'tools/call', { name: 'lody_feedback', arguments: {} }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: 5,
      result: {
        resultType: 'complete',
        isError: true,
        content: [
          expect.objectContaining({ type: 'text', text: expect.stringContaining('feedback') }),
        ],
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'lody', version: '0.1.0' } },
      },
    });
  });

  it('rejects a mismatched modern method header before dispatch', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
        ...sessionContextHeaders(),
      },
      body: modernRequest(3, 'tools/call', { name: 'lody_feedback', arguments: {} }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      id: 3,
      error: { code: -32020 },
    });
  });

  it('rejects GET with 405 instead of holding a stream open', async () => {
    // Awaiting the response IS the assertion: handed to the SDK, this request
    // becomes an SSE stream that never ends and this line never returns.
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: {
        accept: ACCEPT,
        authorization: `Bearer ${TOKEN}`,
        ...sessionContextHeaders(),
      },
    });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    await response.arrayBuffer();
  });

  it('answers 400 when the session context headers are missing', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: INITIALIZE_BODY,
    });

    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error?: { message?: string } };
    expect(payload.error?.message).toContain('session context headers');
  });

  it('answers 401 for a bad bearer token', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        authorization: 'Bearer not-the-token',
        ...sessionContextHeaders(),
      },
      body: INITIALIZE_BODY,
    });

    expect(response.status).toBe(401);
    const payload = (await response.json()) as { error?: { message?: string } };
    expect(payload.error?.message).toBe('Unauthorized');
  });

  it('accepts a session-bound token for its own context and rejects cross-session header spoofing with 401', async () => {
    const rawHeaders = buildLodyMcpHttpHeaders(
      { url: `${baseUrl}/mcp`, token: TOKEN },
      {
        sessionId: 'session-a',
        workspaceId: 'workspace-a',
        machineId: 'machine-a',
        workdir: '/tmp/workdir-a',
      }
    );
    const sessionAHeaders = Object.fromEntries(
      rawHeaders.map((header) => [header.name.toLowerCase(), header.value])
    );

    const okResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        accept: ACCEPT,
        'content-type': 'application/json',
        ...sessionAHeaders,
      },
      body: INITIALIZE_BODY,
    });
    expect(okResponse.status).toBe(200);

    for (const spoofedHeader of [
      { [MCP_HTTP_SESSION_ID_HEADER]: 'session-b' },
      { [MCP_HTTP_WORKSPACE_ID_HEADER]: 'workspace-b' },
      { [MCP_HTTP_MACHINE_ID_HEADER]: 'machine-b' },
      {
        [MCP_HTTP_WORKDIR_B64_HEADER]: Buffer.from('/tmp/workdir-b', 'utf8').toString('base64url'),
      },
    ]) {
      const spoofed = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          accept: ACCEPT,
          'content-type': 'application/json',
          ...sessionAHeaders,
          ...spoofedHeader,
        },
        body: INITIALIZE_BODY,
      });
      expect(spoofed.status).toBe(401);
    }
  });
});

function createFakeHostHandle(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdio: [null, null, null, PassThrough];
  };
  const handshakePipe = new PassThrough();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdio = [null, null, null, handshakePipe];

  let resolveExited!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveExited = resolve;
  });
  let finished = false;
  const finish = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (finished) return;
    finished = true;
    child.exitCode = code;
    child.signalCode = signal;
    handshakePipe.end();
    child.emit('exit', code, signal);
    resolveExited({ code, signal });
  };

  const handle: ProcessHandleLegacy = {
    child: child as unknown as ChildProcess,
    exited,
    terminate: async () => {
      finish(0, 'SIGTERM');
      return { code: 0, signal: 'SIGTERM' };
    },
  };
  return { handle, handshakePipe, finish };
}

describe('MCP HTTP host supervisor & orphan-exit lifecycle', () => {
  afterEach(async () => {
    vi.useRealTimers();
    await stopLodyMcpHttpServer();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('restarts with the same token and port when a host exits immediately after handshake', async () => {
    vi.useFakeTimers();
    const spawned: Array<{
      token: string;
      preferredPort: number;
      host: ReturnType<typeof createFakeHostHandle>;
    }> = [];
    const secondSpawned = signal();
    let nowMs = 1_000;

    const supervisor = new McpHttpHostSupervisor({
      logger: NOOP_LOGGER,
      cliEntrypoint: '/synthetic/lody.js',
      backoffBaseMs: 500,
      backoffMaxMs: 2_000,
      stableUptimeMs: 30_000,
      now: () => nowMs,
      spawnHost: (_entry, env) => {
        const host = createFakeHostHandle(1000 + spawned.length);
        spawned.push({ token: env.token, preferredPort: env.preferredPort, host });
        if (spawned.length === 1) {
          // Once `readHandshake` attaches its pipe listener, write the handshake
          // line and exit in the same synchronous turn — before the microtask
          // resuming after `await this.readHandshake(child)` can attach an exit listener.
          queueMicrotask(() => {
            host.handshakePipe.write(
              `${JSON.stringify({ type: 'lody-mcp-http-listening', port: 45123 })}\n`
            );
            host.finish(1, null);
          });
        } else if (spawned.length === 2) {
          queueMicrotask(() => {
            host.handshakePipe.write(
              `${JSON.stringify({ type: 'lody-mcp-http-listening', port: 45123 })}\n`
            );
            secondSpawned.resolve();
          });
        }
        return host.handle;
      },
    });

    const loop = supervisor.run();
    await vi.advanceTimersByTimeAsync(500);
    await secondSpawned.promise;
    await Promise.resolve();

    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.preferredPort).toBe(45123);
    expect(spawned[1]!.token).toBe(spawned[0]!.token);
    expect(supervisor.getEndpoint()).toEqual({
      url: 'http://127.0.0.1:45123/mcp',
      token: spawned[0]!.token,
    });

    await supervisor.stop();
    await loop;
    expect(supervisor.getEndpoint()).toBeNull();
  });

  it('recovers after exhausting consecutive restart attempts via cooldown instead of giving up permanently', async () => {
    vi.useFakeTimers();
    const recovered = signal();
    let spawnCount = 0;

    const supervisor = new McpHttpHostSupervisor({
      logger: NOOP_LOGGER,
      cliEntrypoint: '/synthetic/lody.js',
      maxRestartAttempts: 2,
      backoffBaseMs: 100,
      backoffMaxMs: 200,
      restartCooldownMs: 5_000,
      now: () => Date.now(),
      spawnHost: () => {
        spawnCount += 1;
        const host = createFakeHostHandle(2000 + spawnCount);
        if (spawnCount <= 3) {
          // 3 failures (> maxRestartAttempts=2) push the supervisor into cooldown.
          host.finish(1, null);
        } else {
          host.handshakePipe.write(
            `${JSON.stringify({ type: 'lody-mcp-http-listening', port: 46200 })}\n`
          );
          recovered.resolve();
        }
        return host.handle;
      },
    });

    const loop = supervisor.run();
    // Advance through the 2 short backoffs (100ms + 200ms); supervisor enters 5000ms cooldown.
    await vi.advanceTimersByTimeAsync(400);
    expect(spawnCount).toBe(3);
    expect(supervisor.getEndpoint()).toBeNull();

    // Advance past cooldown and verify the host restarts and publishes its endpoint.
    await vi.advanceTimersByTimeAsync(5_000);
    await recovered.promise;
    await Promise.resolve();
    expect(spawnCount).toBe(4);
    expect(supervisor.getEndpoint()?.url).toBe('http://127.0.0.1:46200/mcp');

    await supervisor.stop();
    await loop;
  });

  it('clears the module singleton when the supervisor exits so a subsequent start can recover', async () => {
    const firstDone = signal();
    const secondReady = signal();
    let phase = 1;

    await startLodyMcpHttpServer({
      logger: NOOP_LOGGER,
      cliEntrypoint: '/synthetic/lody.js',
      spawnHost: () => {
        const host = createFakeHostHandle(3001);
        if (phase === 1) {
          // Permanent exit code 3 stops the supervisor loop.
          queueMicrotask(() => {
            host.finish(3, null);
            firstDone.resolve();
          });
        }
        return host.handle;
      },
    });
    await firstDone.promise;
    // Allow supervisor.run().finally() to clear the singleton.
    await new Promise((resolve) => setImmediate(resolve));
    expect(getLodyMcpHttpEndpoint()).toBeNull();

    phase = 2;
    await startLodyMcpHttpServer({
      logger: NOOP_LOGGER,
      cliEntrypoint: '/synthetic/lody.js',
      spawnHost: () => {
        const host = createFakeHostHandle(3002);
        queueMicrotask(() => {
          host.handshakePipe.write(
            `${JSON.stringify({ type: 'lody-mcp-http-listening', port: 47300 })}\n`
          );
          secondReady.resolve();
        });
        return host.handle;
      },
    });
    await secondReady.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(getLodyMcpHttpEndpoint()?.url).toBe('http://127.0.0.1:47300/mcp');

    await stopLodyMcpHttpServer();
    expect(getLodyMcpHttpEndpoint()).toBeNull();
  });

  it('shuts down immediately on an already-ended stdin and arms a forced-exit backstop', async () => {
    vi.useFakeTimers();
    vi.stubEnv(MCP_HTTP_TOKEN_ENV, TOKEN);
    const stdin = new PassThrough();
    stdin.end();
    stdin.resume();
    // Drain so readableEnded is already true before runLodyMcpHttpHost attaches listeners.
    await Promise.resolve();

    const signals = new EventEmitter();
    const handshakes: string[] = [];
    const forcedExitCodes: number[] = [];

    await runLodyMcpHttpHost({
      logger: NOOP_LOGGER,
      stdin,
      signals: signals as unknown as Pick<NodeJS.Process, 'on' | 'off'>,
      writeHandshake: (line) => handshakes.push(line),
      exitBackstopMs: 250,
      onForcedExit: (code) => forcedExitCodes.push(code),
    });

    expect(handshakes).toHaveLength(1);
    expect(JSON.parse(handshakes[0]!)).toMatchObject({
      type: 'lody-mcp-http-listening',
      port: expect.any(Number),
    });
    expect(forcedExitCodes).toEqual([]);

    await vi.advanceTimersByTimeAsync(250);
    expect(forcedExitCodes).toEqual([0]);
  });
});
