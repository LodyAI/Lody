/**
 * End-to-end in-memory wire integration suite for ACP v2 negotiation, P1/P2/P3
 * capability routing, unified `session/prompt` + mid-turn `steerPrompt`, `state_update`
 * background work, child-session `subagent_update`, and `$/cancel_request` cancellation.
 *
 * Exercises real `@agentclientprotocol/sdk` `v2.agent()`, `v1.agent()`, and
 * `agentProtocolRouter()` over duplex Web `TransformStream` pairs without mocks or timers.
 */

import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as v1 from '@agentclientprotocol/sdk/unstable';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import type {
  ACPSessionId,
  AcpSessionNotification,
  MachineId,
  SessionId,
  WorkspaceId,
} from '@lody/shared';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../../utils/logger';
import {
  MCP_HTTP_MACHINE_ID_HEADER,
  MCP_HTTP_SESSION_ID_HEADER,
  MCP_HTTP_WORKDIR_B64_HEADER,
  MCP_HTTP_WORKSPACE_ID_HEADER,
} from '../../../mcp/lody-mcp-http-protocol';
import { normalizeAcpSessionCapabilities } from '../../acp-capability-normalization';
import {
  AcpAuthenticationRequiredError,
  AgentClient,
  AgentSteerNotDeliveredError,
  type NativeAgentWork,
} from '../../agent-client';
import { createProtocolVersionCacheStore } from '../../runtime/negotiator';
import { initializeAndSetStandaloneSessionArchived } from '../extensions/archive-port';
import { initializeAndQueryAcpRateLimits } from '../extensions/rate-limits-port';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const createDuplexStreams = (): {
  readonly clientStream: v1.Stream;
  readonly agentStream: v1.Stream;
  readonly clientSentMessages: v1.AnyMessage[];
} => {
  const clientSentMessages: v1.AnyMessage[] = [];
  const clientToAgent = new TransformStream<v1.AnyMessage, v1.AnyMessage>({
    transform(chunk, controller) {
      clientSentMessages.push(chunk);
      controller.enqueue(chunk);
    },
  });
  const agentToClient = new TransformStream<v1.AnyMessage, v1.AnyMessage>();
  return {
    clientStream: {
      readable: agentToClient.readable,
      writable: clientToAgent.writable,
    },
    agentStream: {
      readable: clientToAgent.readable,
      writable: agentToClient.writable,
    },
    clientSentMessages,
  };
};

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('ACP v2 wire protocol driver, V2-first negotiation, and P1/P2/P3 routing', () => {
  it('negotiates V2 in 1 RTT against a dual-stack router, filters MCP transports, and queries session/options', async () => {
    const v1Calls: string[] = [];
    const v2Calls: string[] = [];

    const legacyV1Agent = v1
      .agent({ name: 'dual-agent', version: '2.0.0' })
      .onRequest(v1.methods.agent.initialize, async () => {
        v1Calls.push('v1:initialize');
        return { protocolVersion: 1, agentCapabilities: {} };
      })
      .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'v1-s1' }))
      .onRequest(v1.methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }))
      .onNotification(v1.methods.agent.session.cancel, async () => {});

    const modernV2Agent = v2
      .agent({ name: 'dual-agent', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async ({ params }) => {
        v2Calls.push(`v2:initialize:${params.protocolVersion}`);
        return {
          protocolVersion: 2,
          info: { name: 'dual-agent', title: 'Dual Agent', version: '2.0.0' },
          capabilities: {
            session: {
              options: {},
              mcp: { http: {} },
              prompt: { image: {}, embeddedContext: {}, skill: { inline: {} } },
            },
          },
        };
      })
      .onRequest(v2.methods.agent.session.options, async ({ params }) => {
        v2Calls.push(`v2:options:${params.cwd}`);
        return {
          configOptions: [
            {
              configId: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'pro-v2',
              options: [
                {
                  groupId: 'flagship',
                  name: 'Flagship',
                  options: [{ value: 'pro-v2', name: 'Pro V2' }],
                },
              ],
            },
            {
              configId: 'fast_mode',
              name: 'Fast Mode',
              type: 'boolean',
              currentValue: false,
            },
          ],
          availableCommands: [
            { type: 'command', name: 'compact', description: 'Compact context' },
            {
              type: 'skill',
              name: 'effect-ts',
              description: 'Effect workflows',
              path: '/skills/effect',
            },
          ],
        };
      })
      .onRequest(v2.methods.agent.session.new, async ({ params }) => {
        v2Calls.push(`v2:new:${params.mcpServers.length}`);
        return {
          sessionId: 'v2-sess-1',
          configOptions: [
            {
              configId: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'pro-v2',
              options: [{ value: 'pro-v2', name: 'Pro V2' }],
            },
          ],
          availableCommands: [
            { type: 'skill', name: 'effect-ts', description: 'Effect workflows' },
          ],
        };
      })
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'm1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const router = v2.agentProtocolRouter().withV1(legacyV1Agent).withV2(modernV2Agent);
    const { clientStream, agentStream } = createDuplexStreams();
    const routerConn = router.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-v2-1' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      loadExternalMcpServers: async () => () => ({
        servers: [
          /** Unsupported stdio transport (agent only advertised `mcp.http`) must be filtered out for V2! */
          { name: 'local-stdio', command: '/usr/local/bin/mcp-stdio', args: [], env: [] },
          {
            type: 'http' as const,
            name: 'remote-http',
            url: 'https://mcp.example.com',
            headers: [],
          },
        ],
        problems: [],
      }),
    });

    try {
      const response = await client.startSession(clientStream, '/workspace');
      expect(client.getProtocolVersion()).toBe(2);
      expect(response.sessionId).toBe('v2-sess-1');
      expect(v1Calls).toEqual([]);
      expect(v2Calls).toEqual(['v2:initialize:2', 'v2:new:1']);
      expect(client.currentModel).toMatchObject({ modelId: 'pro-v2', name: 'Pro V2' });
      expect(client.getAvailableCommands()).toEqual([
        { name: 'effect-ts', description: 'Effect workflows', kind: 'skill' },
      ]);

      const discovered = await client.querySessionOptions('/workspace');
      expect(discovered?.configOptions).toHaveLength(2);
      expect(discovered?.availableCommands).toEqual([
        { kind: 'command', name: 'compact', description: 'Compact context' },
        {
          kind: 'skill',
          name: 'effect-ts',
          description: 'Effect workflows',
          path: '/skills/effect',
        },
      ]);
    } finally {
      await client.shutdownRuntime();
      await routerConn.closed;
    }
  });

  it('downgrades to V1 in 1 RTT against v1.agent(), preserves V1 fs capabilities, and caches V1 for subsequent connects', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'acp-v1-downgrade-'));
    const sampleFile = path.join(tempDir, 'hello.txt');
    await writeFile(sampleFile, 'hello from v1 fs', 'utf8');

    const sharedCache = createProtocolVersionCacheStore();
    let observedClientFsReadCap: boolean | undefined;

    const makeV1Agent = () =>
      v1
        .agent({ name: 'pure-v1-agent', version: '1.2.0' })
        .onRequest(v1.methods.agent.initialize, async ({ params }) => {
          observedClientFsReadCap = params.clientCapabilities?.fs?.readTextFile;
          return {
            protocolVersion: 1,
            agentInfo: { name: 'pure-v1-agent', version: '1.2.0' },
            agentCapabilities: { loadSession: true },
          };
        })
        .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'v1-live-1' }))
        .onRequest(v1.methods.agent.session.prompt, async ({ params, client }) => {
          const readRes = await client.request(v1.methods.client.fs.readTextFile, {
            sessionId: params.sessionId,
            path: 'hello.txt',
          });
          await client.notify(v1.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: readRes.content },
            },
          });
          return { stopReason: 'end_turn' };
        })
        .onNotification(v1.methods.agent.session.cancel, async () => {});

    const pair1 = createDuplexStreams();
    const agentConn1 = makeV1Agent().connect(pair1.agentStream);
    const receivedUpdates: AcpSessionNotification[] = [];

    const client1 = new AgentClient({
      sessionId: 'lody-downgrade-1' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'custom', agentType: 'legacy-cli' },
      agentVersionKey: '1.2.0',
      versionCache: sharedCache,
      onUpdateMessage: (u) => receivedUpdates.push(u),
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      const started = await client1.startSession(pair1.clientStream, tempDir);
      expect(client1.getProtocolVersion()).toBe(1);
      expect(started.sessionId).toBe('v1-live-1');
      expect(observedClientFsReadCap).toBe(true);

      /** Only 1 `initialize` request was sent on the wire! */
      const initRequests1 = pair1.clientSentMessages.filter(
        (m) => 'method' in m && m.method === 'initialize'
      );
      expect(initRequests1).toHaveLength(1);

      const promptRes = await client1.prompt('v1-live-1' as ACPSessionId, [
        { type: 'text', text: 'read file' },
      ]);
      expect(promptRes?.stopReason).toBe('end_turn');
      expect(receivedUpdates).toHaveLength(1);
      expect(receivedUpdates[0]?.update).toMatchObject({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello from v1 fs' },
      });

      /** Cache recorded protocolVersion 1; second connection skips V2 probe directly! */
      expect(sharedCache.exportSnapshot()).toEqual({ 'custom:legacy-cli@1.2.0': 1 });

      const pair2 = createDuplexStreams();
      const agentConn2 = makeV1Agent().connect(pair2.agentStream);
      const client2 = new AgentClient({
        sessionId: 'lody-downgrade-2' as SessionId,
        logger: createSilentLogger(),
        terminalManager: {} as never,
        agentConfig: { cliType: 'custom', agentType: 'legacy-cli' },
        agentVersionKey: '1.2.0',
        versionCache: sharedCache,
        onUpdateMessage: () => {},
        onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      });

      try {
        await client2.startSession(pair2.clientStream, tempDir);
        expect(client2.getProtocolVersion()).toBe(1);
        const initRequests2 = pair2.clientSentMessages.filter(
          (m) => 'method' in m && m.method === 'initialize'
        );
        expect(initRequests2).toHaveLength(1);
        expect(
          (initRequests2[0] as { params?: { protocolVersion?: number } }).params?.protocolVersion
        ).toBe(1);
      } finally {
        await client2.shutdownRuntime();
        agentConn2.close();
      }
    } finally {
      await client1.shutdownRuntime();
      agentConn1.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('recovers cleanly to V1 when a strict V1 peer rejects V2 initialize with -32022 and when a V1 router negotiates down', async () => {
    /** Case A: Strict V1 peer that rejects `protocolVersion !== 1` with `-32022`. */
    const strictV1Agent = v1
      .agent({ name: 'strict-v1', version: '1.0.0' })
      .onRequest(v1.methods.agent.initialize, async ({ params }) => {
        if (params.protocolVersion !== 1) {
          throw new v1.RequestError(
            -32022,
            `Unsupported protocol version: ${params.protocolVersion}`,
            {
              requested: params.protocolVersion,
              supported: [1],
            }
          );
        }
        return {
          protocolVersion: 1,
          agentCapabilities: {},
        };
      })
      .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'strict-v1-sess' }))
      .onRequest(v1.methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }))
      .onNotification(v1.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream, clientSentMessages } = createDuplexStreams();
    const strictConn = strictV1Agent.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-strict-v1' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      const res = await client.startSession(clientStream, '/workspace');
      expect(client.getProtocolVersion()).toBe(1);
      expect(res.sessionId).toBe('strict-v1-sess');
      const initMessages = clientSentMessages.filter(
        (m) => 'method' in m && m.method === 'initialize'
      ) as Array<{ params: { protocolVersion: number } }>;
      expect(initMessages.map((m) => m.params.protocolVersion)).toEqual([2, 1]);
    } finally {
      await client.shutdownRuntime();
      strictConn.close();
    }

    /** Case B: `agentProtocolRouter().withV1(...)` negotiates down in 1 RTT. */
    const v1Router = v2.agentProtocolRouter().withV1(
      v1
        .agent({ name: 'router-v1', version: '1.0.0' })
        .onRequest(v1.methods.agent.initialize, async () => ({
          protocolVersion: 1,
          agentCapabilities: {},
        }))
        .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'router-v1-sess' }))
        .onRequest(v1.methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }))
        .onNotification(v1.methods.agent.session.cancel, async () => {})
    );
    const pairB = createDuplexStreams();
    const routerConnB = v1Router.connect(pairB.agentStream);
    const clientB = new AgentClient({
      sessionId: 'lody-router-v1' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    try {
      const resB = await clientB.startSession(pairB.clientStream, '/workspace');
      expect(clientB.getProtocolVersion()).toBe(1);
      expect(resB.sessionId).toBe('router-v1-sess');
    } finally {
      await clientB.shutdownRuntime();
      await routerConnB.closed;
    }
  });

  it('routes overlapping capabilities to V2 (archive, cursorId fork, set_title) while retaining Lody-only goal extension', async () => {
    const wireLog: string[] = [];

    const v2AgentWithOverlap = v2
      .agent({ name: 'overlap-v2', version: '2.1.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'overlap-v2', version: '2.1.0' },
        capabilities: {
          session: {
            archive: {},
            fork: {},
            title: {},
            status: {},
          },
          _meta: {
            'ai.lody/session_archive': { version: 1, mode: 'native' },
            'ai.lody/fork_at_turn': { version: 1 },
            'ai.lody/goal': {
              version: 1,
              actions: ['set', 'pause', 'clear'],
              controlActions: ['pause', 'clear'],
              promptActions: ['set'],
            },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-root' }))
      .onRequest(v2.methods.agent.session.archive, async ({ params }) => {
        wireLog.push(`v2:archive:${params.sessionId}`);
        return {};
      })
      .onRequest(v2.methods.agent.session.unarchive, async ({ params }) => {
        wireLog.push(`v2:unarchive:${params.sessionId}`);
        return {};
      })
      .onRequest(v2.methods.agent.session.setTitle, async ({ params }) => {
        wireLog.push(`v2:set_title:${params.title}`);
        return { title: params.title };
      })
      .onRequest(v2.methods.agent.session.fork, async ({ params }) => {
        wireLog.push(
          `v2:fork:${params.cursorId ?? 'head'}:${Boolean(params._meta?.['ai.lody/fork_at_turn'])}`
        );
        return { sessionId: 'v2-forked' };
      })
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'running' },
        });
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'cursor_update',
            cursorId: 'cur-after-turn-1',
            anchor: { type: 'user_message', messageId: 'turn-1', position: 'after' },
            capabilities: { fork: {} },
          },
        });
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        });
        return { messageId: 'turn-1' };
      })
      .onRequest('*', async ({ method, params }) => {
        wireLog.push(`ext:${method}`);
        if (method === LODY_EXTENSION_METHODS.sessionGoal) {
          return {
            goal: {
              objective: 'Keep shipping',
              status: 'paused',
              ...(typeof params === 'object' && params !== null ? {} : {}),
            },
          };
        }
        return {};
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream } = createDuplexStreams();
    const agentConn = v2AgentWithOverlap.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-overlap' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      await client.startSession(clientStream, '/workspace');
      await client.prompt('v2-root' as ACPSessionId, [{ type: 'text', text: 'first turn' }]);

      await client.setSessionArchived('v2-root' as ACPSessionId, true);
      await client.setSessionArchived('v2-root' as ACPSessionId, false);
      const updatedTitle = await client.setSessionTitle(
        'v2-root' as ACPSessionId,
        'Clean V2 Title'
      );
      expect(updatedTitle).toBe(true);

      const forked = await client.prepareReplacementSession('turn-1');
      expect(forked.sessionId).toBe('v2-forked');

      /** Lody-unique Goal control still uses `_lody/session/goal` on V2! */
      await client.controlGoal('pause');

      expect(wireLog).toEqual([
        'v2:archive:v2-root',
        'v2:unarchive:v2-root',
        'v2:set_title:Clean V2 Title',
        'v2:fork:cur-after-turn-1:false',
        `ext:${LODY_EXTENSION_METHODS.sessionGoal}`,
      ]);
    } finally {
      await client.shutdownRuntime();
      agentConn.close();
    }
  });

  it('executes V2 foreground prompt, mid-turn steerPrompt, background state_update, child-session subagent_update, and $/cancel_request', async () => {
    const allowFinishTurn = createDeferred<void>();
    const runningObserved = createDeferred<void>();
    const idleClearedObserved = createDeferred<void>();
    const permissionStarted = createDeferred<void>();
    const cancelPermController = new AbortController();
    let promptCallCount = 0;
    let rejectNextPrompt = false;
    let permissionOutcomeObserved: string | undefined;
    let agentTurnTask: Promise<void> = Promise.resolve();
    let agentConnectionRef: v2.AgentConnection | null = null;

    const v2StreamingAgent = v2
      .agent({ name: 'streaming-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'streaming-v2', version: '2.0.0' },
        capabilities: {
          session: {
            prompt: { image: {}, embeddedContext: {}, skill: {} },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-live' }))
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        if (rejectNextPrompt) {
          throw v2.RequestError.invalidRequest('Turn just closed before steer arrived');
        }
        promptCallCount += 1;
        if (promptCallCount === 1) {
          agentTurnTask = (async () => {
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'running' },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'user_message',
                messageId: 'u-1',
                content: [{ type: 'text', text: 'initial user prompt' }],
              },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'subagent_update',
                sessionId: 'child-sess-1',
                title: 'Explorer Subagent',
                state: { state: 'running' },
                capabilities: { cancel: {} },
              },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: 'child-sess-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'child-msg-1',
                content: { type: 'text', text: 'child finding' },
              },
            });

            /** Trigger a permission request that the agent cancels via $/cancel_request! */
            const permPromise = client.request(
              v2.methods.client.session.requestPermission,
              {
                sessionId: params.sessionId,
                title: 'Run shell command',
                subject: {
                  type: 'command',
                  command: 'echo test',
                  cwd: '/workspace',
                  toolCallId: 'tc-cmd-1',
                },
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
              },
              {
                cancellationSignal: cancelPermController.signal,
                stopWaitingOnCancel: false,
              }
            );
            await permissionStarted.promise;
            cancelPermController.abort();
            const permRes = await permPromise;
            permissionOutcomeObserved = permRes.outcome.outcome;

            await allowFinishTurn.promise;
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'a-1',
                content: { type: 'text', text: 'Final steered answer' },
              },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                background: [{ type: 'terminal', terminalId: 'bg-term-1' }],
              },
            });
          })();
          return { messageId: 'u-1' };
        }

        /** Second `session/prompt` during active turn is mid-turn V2 steer! */
        expect(params.idempotencyKey).toBeTruthy();
        return { messageId: 'u-steer-2' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream } = createDuplexStreams();
    agentConnectionRef = v2StreamingAgent.connect(agentStream);

    const nativeWorkLog: NativeAgentWork[] = [];
    const client = new AgentClient({
      sessionId: 'lody-v2-turn' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onNativeWorkChanged: (w) => {
        nativeWorkLog.push(w);
        if (w === 'running') runningObserved.resolve();
        if (w === null) idleClearedObserved.resolve();
      },
      onRequestPermission: async () => {
        permissionStarted.resolve();
        /** Never resolves on its own — cancelled by agent's `$/cancel_request`! */
        return await new Promise<never>(() => {});
      },
    });

    try {
      await client.startSession(clientStream, '/workspace');
      expect(client.supportsAcknowledgedSteer()).toBe(true);

      const fgTurn = client.prompt('v2-live' as ACPSessionId, [
        { type: 'text', text: 'initial user prompt' },
      ]);
      await runningObserved.promise;
      expect(client.getNativeWork()).toBe('running');

      /** Mid-turn V2 steer via standard `session/prompt`. */
      const steerRun = client.steerPrompt('v2-live' as ACPSessionId, [
        { type: 'text', text: 'also check cancellation' },
      ]);
      const steerVerdict = await steerRun.outcome;
      expect(steerVerdict.outcome).toBe('applied');
      if (steerVerdict.outcome === 'applied') {
        steerVerdict.application.release();
      }

      /** Provable V2 steer refusal (`-32600`) maps to `not-applied`. */
      rejectNextPrompt = true;
      const refusedSteer = client.steerPrompt('v2-live' as ACPSessionId, [
        { type: 'text', text: 'too late' },
      ]);
      const refusedVerdict = await refusedSteer.outcome;
      expect(refusedVerdict.outcome).toBe('not-applied');
      if (refusedVerdict.outcome === 'not-applied') {
        expect(refusedVerdict.error).toBeInstanceOf(AgentSteerNotDeliveredError);
      }

      allowFinishTurn.resolve();
      await agentTurnTask;
      const completed = await fgTurn;
      expect(completed?.stopReason).toBe('end_turn');
      expect(permissionOutcomeObserved).toBe('cancelled');

      /** Background terminal work keeps `getNativeWork() === 'background'` until cleared! */
      expect(client.getNativeWork()).toBe('background');
      await agentConnectionRef.client.notify(v2.methods.client.session.update, {
        sessionId: 'v2-live',
        update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
      });
      await idleClearedObserved.promise;
      expect(client.getNativeWork()).toBeNull();
      expect(nativeWorkLog).toEqual(['running', 'background', null]);

      /** Entity store isolated root vs child session partitions cleanly and marked prompt echoes! */
      const store = await client.getSessionRuntime().getEntityStore();
      const rootPart = store.partitions.get('v2-live');
      const childPart = store.partitions.get('child-sess-1');
      expect(rootPart?.messages.get('u-1')?.isAcknowledgedLocalEcho).toBe(true);
      expect(rootPart?.acknowledgedPromptMessageIds.has('u-steer-2')).toBe(true);
      expect(rootPart?.subagents.get('child-sess-1')?.childSessionId).toBe('child-sess-1');
      expect(childPart?.messages.get('child-msg-1')?.blocks).toEqual([
        { type: 'text', text: 'child finding' },
      ]);
    } finally {
      await client.shutdownRuntime();
      agentConnectionRef.close();
    }
  });

  it('replays V2 history via session/resume (replayFrom: start + content: [] reset + replay_complete) and falls back to P3 archive when V2 archive is omitted', async () => {
    const archiveCalls: string[] = [];

    const replayV2Agent = v2
      .agent({ name: 'replay-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'replay-v2', version: '2.0.0' },
        capabilities: {
          session: {
            status: {},
          },
          _meta: {
            'ai.lody/session_archive': { version: 1, mode: 'native' },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-replay-sess' }))
      .onRequest(v2.methods.agent.session.resume, async ({ params, client }) => {
        if (
          params.replayFrom &&
          'type' in params.replayFrom &&
          params.replayFrom.type === 'start'
        ) {
          await client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message',
              messageId: 'replayed-a1',
              content: [],
            },
          });
          await client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'replayed-a1',
              content: { type: 'text', text: 'Replayed cleanly' },
            },
          });
          await client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'replay_complete' },
          });
        }
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'idle' },
        });
        return {};
      })
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'm1' }))
      .onRequest('*', async ({ method, params }) => {
        if (
          method === LODY_EXTENSION_METHODS.sessionArchive ||
          method === LODY_EXTENSION_METHODS.sessionUnarchive
        ) {
          archiveCalls.push(
            `p3:${method}:${String((params as { sessionId?: unknown })?.sessionId)}`
          );
        }
        return {};
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream } = createDuplexStreams();
    const agentConn = replayV2Agent.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-v2-replay' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      await client.startSession(clientStream, '/workspace');
      const ports = client.getSessionPorts();
      expect(ports?.archive?.strategy).toBe('lody-extension-native');

      await client.setSessionArchived('v2-replay-sess' as ACPSessionId, true);
      await client.setSessionArchived('v2-replay-sess' as ACPSessionId, false);
      expect(archiveCalls).toEqual([
        `p3:${LODY_EXTENSION_METHODS.sessionArchive}:v2-replay-sess`,
        `p3:${LODY_EXTENSION_METHODS.sessionUnarchive}:v2-replay-sess`,
      ]);

      await ports?.lifecycle.resumeSession?.({
        sessionId: 'v2-replay-sess',
        cwd: '/workspace',
        mcpServers: [],
        mode: 'replay_from_start',
      });

      const store = await client.getSessionRuntime().getEntityStore();
      const part = store.partitions.get('v2-replay-sess');
      expect(part?.replayCompleted).toBe(true);
      expect(part?.messages.get('replayed-a1')?.blocks).toEqual([
        { type: 'text', text: 'Replayed cleanly' },
      ]);
    } finally {
      await client.shutdownRuntime();
      agentConn.close();
    }
  });

  it('probes V2 capabilities via session/options without session/new and encodes leading /skill prompts as V2 skill blocks', async () => {
    const agentLog: string[] = [];
    const observedPrompts: v2.ContentBlock[][] = [];

    const skillV2Agent = v2
      .agent({ name: 'skill-probe-v2', version: '2.2.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'skill-probe-v2', version: '2.2.0' },
        capabilities: {
          session: {
            options: {},
            prompt: { skill: {} },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.options, async ({ params }) => {
        agentLog.push(`options:${params.cwd}`);
        return {
          configOptions: [
            {
              configId: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'v2-fast',
              options: [{ value: 'v2-fast', name: 'V2 Fast' }],
            },
          ],
          availableCommands: [
            {
              type: 'command',
              name: 'compact',
              description: 'Compact context',
              input: { type: 'text', hint: '<branch>' },
            },
            {
              type: 'skill',
              name: 'review-pr',
              description: 'Review PR changes',
            },
          ],
        };
      })
      .onRequest(v2.methods.agent.session.new, async () => {
        agentLog.push('new_session');
        return {
          sessionId: 'v2-skill-sess',
          availableCommands: [
            {
              type: 'command',
              name: 'compact',
              description: 'Compact context',
              input: { type: 'text', hint: '<branch>' },
            },
            {
              type: 'skill',
              name: 'review-pr',
              description: 'Review PR changes',
            },
          ],
        };
      })
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        observedPrompts.push(params.prompt);
        queueMicrotask(() => {
          void client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          });
        });
        return { messageId: `msg-${observedPrompts.length}` };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    /** Phase 1: `probeOptionsOnly: true` calls `session/options` and never `session/new`. */
    const probePair = createDuplexStreams();
    const probeConn = skillV2Agent.connect(probePair.agentStream);
    const probeClient = new AgentClient({
      sessionId: 'lody-probe-only' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      probeOptionsOnly: true,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    try {
      const probeRes = await probeClient.startSession(probePair.clientStream, '/probe-dir');
      expect(probeRes.sessionId).toBe('');
      expect(agentLog).toEqual(['options:/probe-dir']);
      const normalized = normalizeAcpSessionCapabilities(probeRes);
      expect(normalized.models).toEqual([{ modelId: 'v2-fast', name: 'V2 Fast' }]);
      expect(normalized.availableCommands).toEqual([
        { name: 'compact', description: 'Compact context', inputHint: '<branch>' },
        {
          name: 'review-pr',
          description: 'Review PR changes',
          kind: 'skill',
        },
      ]);
    } finally {
      await probeClient.shutdownRuntime();
      probeConn.close();
    }

    /** Phase 2: Real session encodes `/review-pr focus on auth` as `{ type: 'skill' }` + text, while `/compact` stays text. */
    const livePair = createDuplexStreams();
    const liveConn = skillV2Agent.connect(livePair.agentStream);
    const liveClient = new AgentClient({
      sessionId: 'lody-skill-live' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    try {
      await liveClient.startSession(livePair.clientStream, '/workspace');
      await liveClient.prompt('v2-skill-sess' as ACPSessionId, [
        { type: 'text', text: '/review-pr focus on auth' },
      ]);
      await liveClient.prompt('v2-skill-sess' as ACPSessionId, [
        { type: 'text', text: '/compact' },
      ]);
      expect(observedPrompts).toEqual([
        [
          { type: 'skill', name: 'review-pr' },
          { type: 'text', text: 'focus on auth' },
        ],
        [{ type: 'text', text: '/compact' }],
      ]);
    } finally {
      await liveClient.shutdownRuntime();
      liveConn.close();
    }
  });

  it('bridges V2 mcp/message requests and SSE notifications out-of-process to lody-mcp-http-host and enforces session admission', async () => {
    const observedHeaders: Record<string, string | string[] | undefined>[] = [];
    const httpHost = http.createServer((req, res) => {
      observedHeaders.push(req.headers);
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id: string;
          method: string;
          params?: { name?: string };
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { step: 'querying-out-of-process-host' },
          })}\n\n`
        );
        res.end(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `ok:${body.method}:${body.params?.name ?? ''}` }],
            },
          })}\n\n`
        );
      });
    });

    const port = await new Promise<number>((resolve, reject) => {
      httpHost.once('error', reject);
      httpHost.listen(0, '127.0.0.1', () => {
        const addr = httpHost.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind test HTTP host'));
          return;
        }
        resolve(addr.port);
      });
    });

    const mcpCaller = new v2.McpOverAcpCaller({
      clientInfo: { name: 'sandboxed-v2-agent', version: '2.0.0' },
    });
    let mountedServers: v2.McpServer[] = [];
    const receivedNotifications: v2.McpNotification[] = [];
    let spoofedErrorCode: number | undefined;

    const sandboxedAgent = v2
      .agent({ name: 'sandboxed-v2-agent', version: '2.0.0' })
      .onNotification(v2.methods.agent.mcp.message, mcpCaller.handleNotification)
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'sandboxed-v2-agent', version: '2.0.0' },
        capabilities: {
          session: {
            mcp: { acp: {} },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async ({ params }) => {
        mountedServers = params.mcpServers;
        return { sessionId: 'v2-mcp-sess' };
      })
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        const acpServer = mountedServers.find(v2.isMcpServerAcp);
        if (!acpServer) {
          throw new Error('Expected built-in Lody MCP server mounted with type=acp');
        }
        const outcome = await mcpCaller.request(
          client,
          acpServer.serverId,
          'tools/call',
          { name: 'lody_catalog', arguments: { action: 'projects' } },
          {
            sessionId: params.sessionId,
            onNotification: (n) => receivedNotifications.push(n),
          }
        );

        await mcpCaller
          .request(
            client,
            acpServer.serverId,
            'tools/call',
            { name: 'lody_catalog', arguments: { action: 'projects' } },
            { sessionId: 'spoofed-foreign-session' }
          )
          .catch((err: { code?: number }) => {
            spoofedErrorCode = err.code;
          });

        const text =
          'result' in outcome ? JSON.stringify(outcome.result) : `err:${outcome.error.message}`;
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message',
            messageId: 'a-mcp',
            content: [{ type: 'text', text }],
          },
        });
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        });
        return { messageId: 'u-mcp' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream } = createDuplexStreams();
    const agentConn = sandboxedAgent.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-mcp-bridge' as SessionId,
      workspaceId: 'ws-123' as WorkspaceId,
      machineId: 'mach-456' as MachineId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      mcpHttpEndpointOverride: () => ({
        url: `http://127.0.0.1:${port}/mcp`,
        token: 'secret-host-bearer-token',
      }),
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      await client.startSession(clientStream, '/sandbox/project');
      expect(mountedServers).toHaveLength(1);
      expect(mountedServers[0]).toMatchObject({ type: 'acp', name: 'lody' });

      const promptRes = await client.prompt('v2-mcp-sess' as ACPSessionId, [
        { type: 'text', text: 'call mcp' },
      ]);
      expect(promptRes?.stopReason).toBe('end_turn');
      expect(observedHeaders).toHaveLength(1);
      expect(observedHeaders[0]).toMatchObject({
        authorization: 'Bearer secret-host-bearer-token',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'lody_catalog',
        [MCP_HTTP_SESSION_ID_HEADER]: 'lody-mcp-bridge',
        [MCP_HTTP_WORKSPACE_ID_HEADER]: 'ws-123',
        [MCP_HTTP_MACHINE_ID_HEADER]: 'mach-456',
        [MCP_HTTP_WORKDIR_B64_HEADER]: Buffer.from('/sandbox/project', 'utf8').toString(
          'base64url'
        ),
      });
      expect(receivedNotifications).toEqual([
        {
          method: 'notifications/progress',
          params: { step: 'querying-out-of-process-host' },
        },
      ]);
      expect(spoofedErrorCode).toBe(-32602);
    } finally {
      await client.shutdownRuntime();
      agentConn.close();
      await new Promise<void>((resolve) => {
        httpHost.closeAllConnections();
        httpHost.close(() => resolve());
      });
    }
  });

  it('supports standalone sessionless V2 archive/unarchive and rate-limit queries', async () => {
    const standaloneLog: string[] = [];
    const standaloneV2Agent = v2
      .agent({ name: 'standalone-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'standalone-v2', version: '2.0.0' },
        capabilities: {
          session: { archive: {} },
          _meta: {
            'ai.lody/rate_limits': { version: 1, query: true },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.archive, async ({ params }) => {
        standaloneLog.push(`v2:archive:${params.sessionId}`);
        return {};
      })
      .onRequest('*', async ({ method }) => {
        if (method === LODY_EXTENSION_METHODS.rateLimitsGet) {
          standaloneLog.push('ext:rate_limits');
          return {
            rateLimits: [
              {
                limitId: '5h',
                scope: { providerId: 'synthetic' },
                windows: [
                  {
                    label: '5h',
                    usedPercent: 18,
                    windowDurationSeconds: 18_000,
                    resetsAtEpochSeconds: 1_900_000_000,
                  },
                ],
              },
            ],
            fetchedAtEpochSeconds: 1_899_999_000,
          };
        }
        return {};
      });

    const archivePair = createDuplexStreams();
    const archiveConn = standaloneV2Agent.connect(archivePair.agentStream);
    try {
      const res = await initializeAndSetStandaloneSessionArchived(archivePair.clientStream, {
        nativeSessionId: 'native-s-42',
        archived: true,
        shouldApply: async () => true,
      });
      expect(res).toBe('native');
    } finally {
      archiveConn.close();
    }

    const quotaPair = createDuplexStreams();
    const quotaConn = standaloneV2Agent.connect(quotaPair.agentStream);
    try {
      const snapshot = await initializeAndQueryAcpRateLimits(quotaPair.clientStream);
      expect(snapshot.rateLimits).toHaveLength(1);
      expect(snapshot.rateLimits[0]).toMatchObject({
        limitId: '5h',
        scope: { providerId: 'synthetic' },
      });
    } finally {
      quotaConn.close();
    }

    expect(standaloneLog).toEqual(['v2:archive:native-s-42', 'ext:rate_limits']);
  });

  it('surfaces V2 prompt SubmissionOutcome receipt before turn completion and classifies pre-insert auth refusal', async () => {
    let requireAuth = false;
    let releaseTurnIdle: (() => void) | undefined;
    const turnIdleGate = new Promise<void>((resolve) => {
      releaseTurnIdle = resolve;
    });

    const v2TurnAgent = v2
      .agent({ name: 'v2-receipt-agent', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'v2-receipt-agent', version: '2.0.0' },
        capabilities: { session: {} },
        authMethods: [
          {
            methodId: 'oauth',
            name: 'Sign in with OAuth',
          },
        ],
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-receipt-sess' }))
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        if (requireAuth) {
          throw new v2.RequestError(-32000, 'Authentication required');
        }
        void (async () => {
          await turnIdleGate;
          await client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'a-1',
              content: { type: 'text', text: 'completed after receipt' },
            },
          });
          await client.notify(v2.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
            },
          });
        })();
        return { messageId: 'u-inserted-1' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const { clientStream, agentStream } = createDuplexStreams();
    const agentConn = v2TurnAgent.connect(agentStream);
    const eventsOrder: string[] = [];

    const client = new AgentClient({
      sessionId: 'lody-receipt-1' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: (u) => {
        if (u.update.sessionUpdate === 'agent_message_chunk') {
          eventsOrder.push('assistant_chunk');
        }
      },
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      await client.startSession(clientStream, '/workspace');

      let resolveInsertedReceipt: (() => void) | undefined;
      const insertedReceiptSeen = new Promise<void>((resolve) => {
        resolveInsertedReceipt = resolve;
      });

      const promptPromise = client.prompt(
        'v2-receipt-sess' as ACPSessionId,
        [{ type: 'text', text: 'hello receipt' }],
        {
          onSubmissionOutcome: (outcome) => {
            eventsOrder.push(
              `outcome:${outcome.status}:${'messageId' in outcome ? outcome.messageId : ''}`
            );
            resolveInsertedReceipt?.();
          },
        }
      );

      await insertedReceiptSeen;
      /** Receipt arrives immediately upon `session/prompt` response, BEFORE assistant chunk or idle! */
      expect(eventsOrder).toEqual(['outcome:inserted:u-inserted-1']);
      expect(client.getLastSubmissionOutcome()).toEqual({
        status: 'inserted',
        messageId: 'u-inserted-1',
      });

      releaseTurnIdle?.();
      const res = await promptPromise;
      expect(res?.stopReason).toBe('end_turn');
      expect(eventsOrder).toEqual(['outcome:inserted:u-inserted-1', 'assistant_chunk']);

      /** Pre-insertion refusal (`-32000`) emits `rejected_before_insert` and raises `AcpAuthenticationRequiredError`. */
      requireAuth = true;
      const authOutcomes: unknown[] = [];
      await expect(
        client.prompt('v2-receipt-sess' as ACPSessionId, [{ type: 'text', text: 'needs auth' }], {
          onSubmissionOutcome: (outcome) => {
            authOutcomes.push(outcome);
          },
        })
      ).rejects.toBeInstanceOf(AcpAuthenticationRequiredError);

      expect(authOutcomes).toEqual([
        expect.objectContaining({
          status: 'rejected_before_insert',
          code: -32000,
          isAuthRequired: true,
        }),
      ]);
    } finally {
      await client.shutdownRuntime();
      agentConn.close();
    }
  });
});
