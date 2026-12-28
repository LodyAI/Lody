/**
 * Two-tier test suite for ACP v2 drivers:
 * - Real in-memory wire E2E tests over `@agentclientprotocol/sdk` (`v2.agent()`,
 *   `v1.agent()`, `agentProtocolRouter()`) with duplex Web `TransformStream` pairs.
 * - Pure unit tests for V2 event mapping, legacy diff projection, and valve abort cleanup.
 */

import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as v1 from '@agentclientprotocol/sdk/unstable';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import {
  applyNotificationOnHistory,
  type ACPSessionId,
  type AcpSessionNotification,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  applyDomainEventToEntityStore,
  asAgentWireSessionId,
  createAcpEntityStore,
  registerSubmittedUserMessageId,
  resolveEntitySessionScope,
  rootSessionScope,
  setRootWireSession,
} from '@lody/shared/agent-domain';
import type { LoroRepo } from 'loro-repo';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Logger } from '../../../utils/logger';
import {
  deriveLodyMcpHttpSessionToken,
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
  type AgentClientOptions,
  type NativeAgentWork,
} from '../../agent-client';
import {
  AgentPromptRejectedBeforeInsertError,
  getSubmissionOutcomeFromError,
} from '../../runtime/session-runtime';
import {
  getACPErrorUserMessage,
  mapACPErrorToFailureReason,
  parseACPError,
} from '../../../session/acp-error-classification';
import { formatErrorMessage } from '../../../utils/format-error';
import {
  initializeAndQueryAcpRateLimits,
  initializeAndSetStandaloneSessionArchived,
} from '../extensions/lody-extensions';
import {
  createProtocolVersionCacheStore,
  negotiateWireDriverOnStream,
  withStandaloneNegotiatedConnection,
} from '../negotiate-connection';
import { connectV1WireDriver } from '../v1/v1-driver';
import { assembleV2SessionPorts, encodeMcpServersForV2 } from './v2-driver';
import { mapV2NegotiatedCapabilities, mapV2SessionNotification } from './v2-event-mapper';
import {
  V2_LEGACY_DIFFS_META_KEY,
  projectEntityTransitionsToLegacyNotifications,
  toLegacyRequestPermission,
} from './v2-legacy-compat';
import { composeTestSessionDoc } from '../../../../tests/session-doc-fixture';
import { handleACPUpdateMessage, type AcpAgentEditEvidence } from '../../../lib/acp/history';
import {
  mergePendingDiffStoreEvents,
  pendingEventsFromAgentEditEvidenceBatch,
} from '../../../lib/code-collab/code-collab-v2-diff-evidence';
import { CodeCollabV2DiffStore } from '../../../lib/code-collab/code-collab-v2-diff-store';
import { SessionDocument } from '../../../lib/loro/doc';
import { createSessionBackend } from '../../../session/session-backend';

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

interface ConnectableAgent<Conn extends { readonly closed: Promise<void>; close?: () => void }> {
  connect(stream: v1.Stream): Conn;
}

const withTestClient = async <Conn extends { readonly closed: Promise<void>; close?: () => void }>(
  agent: ConnectableAgent<Conn>,
  options: Omit<
    AgentClientOptions,
    'logger' | 'terminalManager' | 'onUpdateMessage' | 'onRequestPermission'
  > &
    Partial<Pick<AgentClientOptions, 'onUpdateMessage' | 'onRequestPermission'>>,
  run: (ctx: {
    readonly client: AgentClient;
    readonly clientStream: v1.Stream;
    readonly agentConn: Conn;
    readonly clientSentMessages: v1.AnyMessage[];
  }) => Promise<void>
): Promise<void> => {
  const { clientStream, agentStream, clientSentMessages } = createDuplexStreams();
  const agentConn = agent.connect(agentStream);
  const client = new AgentClient({
    logger: createSilentLogger(),
    terminalManager: {} as never,
    onUpdateMessage: () => {},
    onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    ...options,
  });
  try {
    await run({ client, clientStream, agentConn, clientSentMessages });
  } finally {
    await client.shutdownRuntime();
    if (typeof agentConn.close === 'function') {
      agentConn.close();
    } else {
      await agentConn.closed;
    }
  }
};

describe('ACP v2 wire protocol E2E over duplex SDK streams', () => {
  it('delivers a V1 answer queued behind an in-flight update before prompt completion', async () => {
    const sessionId = 'v1-tail-output';
    const answerSent = createDeferred();
    const releaseUpdate = createDeferred();
    const output: string[] = [];
    const { agentStream, clientStream } = createDuplexStreams();
    const agent = v1
      .agent({ name: 'v1-tail-output', version: '1.0.0' })
      .onRequest(v1.methods.agent.session.prompt, async ({ client }) => {
        await client.notify(v1.methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'auto' },
        });
        await client.notify(v1.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Answer' },
          },
        });
        answerSent.resolve();
        return { stopReason: 'end_turn' };
      })
      .onRequest(v1.methods.agent.session.list, () => ({ sessions: [] }))
      .connect(agentStream);
    const connection = connectV1WireDriver(clientStream, {
      sessionUpdate: async ({ update }) => {
        if (update.sessionUpdate === 'current_mode_update') await releaseUpdate.promise;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          output.push(update.content.text);
        }
      },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const prompt = connection
      .prompt({ sessionId, prompt: [{ type: 'text', text: 'Reply' }] })
      .then(({ stopReason }) => ({ stopReason, output: [...output] }));
    try {
      await answerSent.promise;
      await connection.listSessions({});
      releaseUpdate.resolve();
      expect(await prompt).toEqual({ stopReason: 'end_turn', output: ['Answer'] });
    } finally {
      releaseUpdate.resolve();
      connection.close();
      agent.close();
      await Promise.allSettled([prompt, connection.closed, agent.closed]);
    }
  });

  it('negotiates V2 in 1 RTT, probes session/options without session/new, filters MCP transports, and encodes /skill blocks', async () => {
    const v1Calls: string[] = [];
    const v2Calls: string[] = [];
    const observedPrompts: v2.ContentBlock[][] = [];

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
            {
              type: 'command',
              name: 'compact',
              description: 'Compact context',
              input: { type: 'text', hint: '<branch>' },
            },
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
            { type: 'command', name: 'compact', description: 'Compact context' },
            { type: 'skill', name: 'effect-ts', description: 'Effect workflows' },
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
        return { messageId: `m-${observedPrompts.length}` };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const router = v2.agentProtocolRouter().withV1(legacyV1Agent).withV2(modernV2Agent);

    /** Phase 1: `probeOptionsOnly: true` calls `session/options` and never `session/new`. */
    await withTestClient(
      router,
      { sessionId: 'lody-probe-only' as SessionId, probeOptionsOnly: true },
      async ({ client, clientStream }) => {
        const probeRes = await client.startSession(clientStream, '/probe-dir');
        expect(client.getProtocolVersion()).toBe(2);
        expect(probeRes.sessionId).toBe('');
        expect(v1Calls).toEqual([]);
        expect(v2Calls).toEqual(['v2:initialize:2', 'v2:options:/probe-dir']);
        const normalized = normalizeAcpSessionCapabilities(probeRes);
        expect(normalized.models).toEqual([{ modelId: 'pro-v2', name: 'Pro V2' }]);
        expect(normalized.availableCommands).toEqual([
          { name: 'compact', description: 'Compact context', inputHint: '<branch>' },
          { name: 'effect-ts', description: 'Effect workflows', kind: 'skill' },
        ]);
      }
    );

    /** Phase 2: Live session filters unsupported stdio MCP and expands leading `/skill` prompts. */
    await withTestClient(
      router,
      {
        sessionId: 'lody-v2-1' as SessionId,
        loadExternalMcpServers: async () => () => ({
          servers: [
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
      },
      async ({ client, clientStream }) => {
        const response = await client.startSession(clientStream, '/workspace');
        expect(response.sessionId).toBe('v2-sess-1');
        expect(v2Calls).toEqual([
          'v2:initialize:2',
          'v2:options:/probe-dir',
          'v2:initialize:2',
          'v2:new:1',
        ]);
        expect(client.currentModel).toMatchObject({ modelId: 'pro-v2', name: 'Pro V2' });

        await client.prompt('v2-sess-1' as ACPSessionId, [
          { type: 'text', text: '/effect-ts refactor runtime' },
        ]);
        await client.prompt('v2-sess-1' as ACPSessionId, [{ type: 'text', text: '/compact' }]);
        expect(observedPrompts).toEqual([
          [
            { type: 'skill', name: 'effect-ts' },
            { type: 'text', text: 'refactor runtime' },
          ],
          [{ type: 'text', text: '/compact' }],
        ]);
      }
    );
  });

  it.each([
    [1, 'startup'],
    [2, 'startup'],
    [1, 'empty'],
    [2, 'empty'],
    [1, 'omitted'],
    [2, 'omitted'],
    [1, 'switch'],
    [2, 'switch'],
  ] as const)(
    'fences queued ACP v%s %s config notifications against newer RPC results without blocking',
    async (version, step) => {
      const sessionId = 'queued-config';
      const option = (currentValue: string) => ({
        type: 'select' as const,
        name: 'Thought level',
        currentValue,
        options: ['low', 'high', 'xhigh'].map((value) => ({ name: value, value })),
      });
      const wireOptions = (level: string) => [
        version === 1
          ? { id: 'thought_level', ...option(level) }
          : { configId: 'thought_level', ...option(level) },
      ];
      const sendUpdate = async (
        client: v1.AgentConnection['client'] | v2.AgentConnection['client'],
        update: Record<string, unknown>
      ) => {
        if (version === 1) {
          await (client as v1.AgentConnection['client']).notify(v1.methods.client.session.update, {
            sessionId,
            update: update as v1.SessionUpdate,
          });
        } else {
          await (client as v2.AgentConnection['client']).notify(v2.methods.client.session.update, {
            sessionId,
            update: update as v2.SessionUpdate,
          });
        }
      };
      const sendQueuedStale = async (
        client: v1.AgentConnection['client'] | v2.AgentConnection['client']
      ) => {
        await sendUpdate(client, {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        });
        await sendUpdate(client, {
          sessionUpdate: 'config_option_update',
          configOptions: wireOptions('high'),
        });
      };
      const newResponse = () =>
        step === 'omitted'
          ? { sessionId }
          : {
              sessionId,
              configOptions:
                step === 'empty' ? [] : wireOptions(step === 'startup' ? 'xhigh' : 'high'),
            };
      const agent =
        version === 1
          ? v1
              .agent({ name: 'test' })
              .onRequest(v1.methods.agent.initialize, async () => ({
                protocolVersion: 1,
                agentCapabilities: {},
              }))
              .onRequest(v1.methods.agent.session.new, async ({ client }) => {
                if (step !== 'switch') await sendQueuedStale(client);
                return newResponse() as v1.NewSessionResponse;
              })
              .onRequest(v1.methods.agent.session.setConfigOption, async ({ client }) => {
                await sendQueuedStale(client);
                return { configOptions: wireOptions('xhigh') } as v1.SetSessionConfigOptionResponse;
              })
          : v2
              .agent({ name: 'test' })
              .onRequest(v2.methods.agent.initialize, async () => ({
                protocolVersion: 2,
                info: { name: 'test', version: '2' },
                capabilities: { session: {} },
              }))
              .onRequest(v2.methods.agent.session.new, async ({ client }) => {
                if (step !== 'switch') await sendQueuedStale(client);
                return newResponse() as v2.NewSessionResponse;
              })
              .onRequest(v2.methods.agent.session.setConfigOption, async ({ client }) => {
                await sendQueuedStale(client);
                return { configOptions: wireOptions('xhigh') } as v2.SetSessionConfigOptionResponse;
              });

      const observedLevels: string[] = [];
      let sentinelSeen = createDeferred();
      await withTestClient<v1.AgentConnection | v2.AgentConnection>(
        agent,
        {
          sessionId: 'test-queued' as SessionId,
          onUpdateMessage: (msg) => {
            if (msg.update.sessionUpdate === 'config_option_update') {
              const thought = msg.update.configOptions.find((item) => item.id === 'thought_level');
              if (thought?.type === 'select') observedLevels.push(thought.currentValue);
            }
            if (
              msg.update.sessionUpdate === 'available_commands_update' &&
              msg.update.availableCommands.some((cmd) => cmd.name === 'sentinel')
            ) {
              sentinelSeen.resolve();
            }
          },
        },
        async ({ client, clientStream, agentConn }) => {
          const sendSentinel = async () => {
            sentinelSeen = createDeferred();
            await sendUpdate(agentConn.client, {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                version === 1
                  ? { name: 'sentinel', description: 'sentinel' }
                  : { type: 'command', name: 'sentinel', description: 'sentinel' },
              ],
            });
            await sentinelSeen.promise;
          };

          const start = () => client.startSession(clientStream, '/workspace');
          if (step === 'switch') await start();

          const gate = createDeferred();
          vi.spyOn(client['sessionRuntime'], 'awaitSteerBarrier').mockImplementationOnce(
            () => gate.promise
          );

          if (step === 'switch') {
            await client.setSessionConfigOption(
              sessionId as ACPSessionId,
              'thought_level',
              'xhigh'
            );
          } else {
            await start();
          }
          expect(client.getProtocolVersion()).toBe(version);
          if (step === 'empty') expect(client.getConfigOptions()).toEqual([]);
          else if (step !== 'omitted') {
            expect(client.getConfigOptions()[0]?.currentValue).toBe('xhigh');
          }

          gate.resolve();
          await sendSentinel();

          if (step === 'empty') {
            expect(client.getConfigOptions()).toEqual([]);
            expect(observedLevels).toEqual([]);
          } else if (step === 'omitted') {
            expect(client.getConfigOptions()[0]?.currentValue).toBe('high');
            expect(observedLevels).toEqual(['high']);
          } else {
            expect(client.getConfigOptions()[0]?.currentValue).toBe('xhigh');
            expect(observedLevels).toEqual([]);
          }

          if (step === 'switch') {
            await sendUpdate(agentConn.client, {
              sessionUpdate: 'config_option_update',
              configOptions: wireOptions('low'),
            });
            await sendSentinel();
            expect(client.getConfigOptions()[0]?.currentValue).toBe('low');
            expect(observedLevels).toEqual(['low']);
          }
        }
      );
    }
  );

  it('downgrades to V1 in 1 RTT against v1.agent(), preserves V1 fs capabilities, and caches V1 for subsequent connects', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'acp-v1-downgrade-'));
    await writeFile(path.join(tempDir, 'hello.txt'), 'hello from v1 fs', 'utf8');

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

    try {
      const receivedUpdates: AcpSessionNotification[] = [];
      await withTestClient(
        makeV1Agent(),
        {
          sessionId: 'lody-downgrade-1' as SessionId,
          agentConfig: { cliType: 'custom', agentType: 'legacy-cli' },
          agentVersionKey: '1.2.0',
          versionCache: sharedCache,
          onUpdateMessage: (u) => receivedUpdates.push(u),
        },
        async ({ client, clientStream, clientSentMessages }) => {
          const started = await client.startSession(clientStream, tempDir);
          expect(client.getProtocolVersion()).toBe(1);
          expect(started.sessionId).toBe('v1-live-1');
          expect(observedClientFsReadCap).toBe(true);
          expect(
            clientSentMessages.filter((m) => 'method' in m && m.method === 'initialize')
          ).toHaveLength(1);

          const promptRes = await client.prompt('v1-live-1' as ACPSessionId, [
            { type: 'text', text: 'read file' },
          ]);
          expect(promptRes?.stopReason).toBe('end_turn');
          expect(receivedUpdates[0]?.update).toMatchObject({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello from v1 fs' },
          });
        }
      );

      expect(sharedCache.exportSnapshot()).toEqual({ 'custom:legacy-cli@1.2.0': 1 });

      await withTestClient(
        makeV1Agent(),
        {
          sessionId: 'lody-downgrade-2' as SessionId,
          agentConfig: { cliType: 'custom', agentType: 'legacy-cli' },
          agentVersionKey: '1.2.0',
          versionCache: sharedCache,
        },
        async ({ client, clientStream, clientSentMessages }) => {
          await client.startSession(clientStream, tempDir);
          expect(client.getProtocolVersion()).toBe(1);
          const initRequests = clientSentMessages.filter(
            (m) => 'method' in m && m.method === 'initialize'
          ) as Array<{ params?: { protocolVersion?: number } }>;
          expect(initRequests.map((m) => m.params?.protocolVersion)).toEqual([1]);
        }
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('recovers to V1 on strict -32022 rejection and closes underlying stream on negotiation abort', async () => {
    const strictV1Agent = v1
      .agent({ name: 'strict-v1', version: '1.0.0' })
      .onRequest(v1.methods.agent.initialize, async ({ params }) => {
        if (params.protocolVersion !== 1) {
          throw new v1.RequestError(
            -32022,
            `Unsupported protocol version: ${params.protocolVersion}`
          );
        }
        return { protocolVersion: 1, agentCapabilities: {} };
      })
      .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'strict-v1-sess' }))
      .onRequest(v1.methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }))
      .onNotification(v1.methods.agent.session.cancel, async () => {});

    await withTestClient(
      strictV1Agent,
      { sessionId: 'lody-strict-v1' as SessionId },
      async ({ client, clientStream, clientSentMessages }) => {
        const res = await client.startSession(clientStream, '/workspace');
        expect(client.getProtocolVersion()).toBe(1);
        expect(res.sessionId).toBe('strict-v1-sess');
        const initMessages = clientSentMessages.filter(
          (m) => 'method' in m && m.method === 'initialize'
        ) as Array<{ params: { protocolVersion: number } }>;
        expect(initMessages.map((m) => m.params.protocolVersion)).toEqual([2, 1]);
      }
    );

    /** Verify P0 valve abort fix: aborting during V2 initialize cancels & closes underlying stream. */
    let underlyingCancelled = false;
    let underlyingAborted = false;
    const rawStream: v1.Stream = {
      readable: new ReadableStream({
        cancel() {
          underlyingCancelled = true;
        },
      }),
      writable: new WritableStream({
        abort() {
          underlyingAborted = true;
        },
      }),
    };
    const controller = new AbortController();
    const pending = negotiateWireDriverOnStream({
      target: rawStream,
      signal: controller.signal,
      v2InitRequest: {
        protocolVersion: 2,
        info: { name: 'test', version: '1.0.0' },
        capabilities: {},
      },
      v1InitRequest: { protocolVersion: v1.PROTOCOL_VERSION, clientCapabilities: {} },
      v2Callbacks: {
        sessionUpdate: async () => {},
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
      v1Callbacks: {
        sessionUpdate: async () => {},
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
    });
    queueMicrotask(() => controller.abort(new Error('cancelled by caller')));
    await expect(pending).rejects.toThrow();
    expect(underlyingCancelled || underlyingAborted).toBe(true);
  });

  it('carries clientInfo on the V2 probe and V1 re-initialize so a V1 agent advertises acknowledged steering', async () => {
    /**
     * `bub_acp_server` only advertises `agentCapabilities._meta.lody.steering` when the
     * initialize params carry `clientInfo.name === 'lody'`. Both V1 handshake paths must
     * deliver it: the downgrade answer to the V2 probe (used without a V1 re-send) and the
     * `-32022` re-initialize.
     */
    const makeSteeringV1Agent = (mode: 'downgrade' | 'reject') =>
      v1
        .agent({ name: 'steering-v1', version: '1.3.0' })
        .onRequest(v1.methods.agent.initialize, async ({ params }) => {
          if (mode === 'reject' && params.protocolVersion !== 1) {
            throw new v1.RequestError(
              -32022,
              `Unsupported protocol version: ${params.protocolVersion}`
            );
          }
          const isLodyClient = params.clientInfo?.name === 'lody';
          return {
            protocolVersion: 1,
            agentInfo: { name: 'steering-v1', version: '1.3.0' },
            agentCapabilities: isLodyClient
              ? {
                  _meta: {
                    lody: {
                      steering: {
                        version: 1,
                        transport: 'request',
                        upstreamTurn: 'same',
                        configPolicy: 'active',
                      },
                    },
                  },
                }
              : {},
          };
        })
        .onRequest(v1.methods.agent.session.new, async () => ({ sessionId: 'steering-v1-sess' }))
        .onRequest(v1.methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }))
        .onNotification(v1.methods.agent.session.cancel, async () => {});

    for (const mode of ['downgrade', 'reject'] as const) {
      await withTestClient(
        makeSteeringV1Agent(mode),
        { sessionId: `lody-steering-${mode}` as SessionId },
        async ({ client, clientStream, clientSentMessages }) => {
          const res = await client.startSession(clientStream, '/workspace');
          expect(client.getProtocolVersion()).toBe(1);
          expect(res.sessionId).toBe('steering-v1-sess');

          expect(client.supportsAcknowledgedSteer()).toBe(true);
          expect(client.getAcknowledgedSteerCapability()).toMatchObject({
            transport: 'request',
            requestMethod: '_lody/session/steer',
            upstreamTurn: 'same',
            configPolicy: 'active',
          });

          const initMessages = clientSentMessages.filter(
            (m) => 'method' in m && m.method === 'initialize'
          ) as Array<{
            params?: { protocolVersion?: number; clientInfo?: { name?: string } | null };
          }>;
          expect(initMessages.map((m) => m.params?.protocolVersion)).toEqual(
            mode === 'downgrade' ? [2] : [2, 1]
          );
          expect(initMessages.map((m) => m.params?.clientInfo?.name)).toEqual(
            mode === 'downgrade' ? ['lody'] : ['lody', 'lody']
          );
        }
      );
    }
  });

  it('routes overlapping capabilities to V2 (P2 > P3), retains Lody-only goal, and falls back to P3 archive when V2 archive is omitted', async () => {
    const wireLog: string[] = [];

    const v2AgentWithOverlap = v2
      .agent({ name: 'overlap-v2', version: '2.1.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'overlap-v2', version: '2.1.0' },
        capabilities: {
          session: { archive: {}, fork: {}, title: {}, status: {} },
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
      .onRequest('*', async ({ method }) => {
        wireLog.push(`ext:${method}`);
        if (method === LODY_EXTENSION_METHODS.sessionGoal) {
          return { goal: { objective: 'Keep shipping', status: 'paused' } };
        }
        return {};
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      v2AgentWithOverlap,
      { sessionId: 'lody-overlap' as SessionId },
      async ({ client, clientStream }) => {
        await client.startSession(clientStream, '/workspace');
        await client.prompt('v2-root' as ACPSessionId, [{ type: 'text', text: 'first turn' }]);
        await client.setSessionArchived('v2-root' as ACPSessionId, true);
        await client.setSessionArchived('v2-root' as ACPSessionId, false);
        expect(await client.setSessionTitle('v2-root' as ACPSessionId, 'Clean V2 Title')).toBe(
          true
        );
        const forked = await client.prepareReplacementSession('turn-1');
        expect(forked.sessionId).toBe('v2-forked');
        await client.controlGoal('pause');
      }
    );

    expect(wireLog).toEqual([
      'v2:archive:v2-root',
      'v2:unarchive:v2-root',
      'v2:set_title:Clean V2 Title',
      'v2:fork:cur-after-turn-1:false',
      `ext:${LODY_EXTENSION_METHODS.sessionGoal}`,
    ]);

    /** When V2 omits `capabilities.session.archive`, P3 `_lody/session/archive` handles archive/unarchive. */
    const p3ArchiveLog: string[] = [];
    const p3FallbackAgent = v2
      .agent({ name: 'p3-archive-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'p3-archive-v2', version: '2.0.0' },
        capabilities: {
          session: {},
          _meta: { 'ai.lody/session_archive': { version: 1, mode: 'native' } },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-p3-sess' }))
      .onRequest('*', async ({ method, params }) => {
        p3ArchiveLog.push(`${method}:${String((params as { sessionId?: unknown })?.sessionId)}`);
        return {};
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      p3FallbackAgent,
      { sessionId: 'lody-p3-archive' as SessionId },
      async ({ client, clientStream }) => {
        await client.startSession(clientStream, '/workspace');
        expect(client.getSessionPorts()?.archive?.strategy).toBe('lody-extension-native');
        await client.setSessionArchived('v2-p3-sess' as ACPSessionId, true);
        await client.setSessionArchived('v2-p3-sess' as ACPSessionId, false);
      }
    );
    expect(p3ArchiveLog).toEqual([
      `${LODY_EXTENSION_METHODS.sessionArchive}:v2-p3-sess`,
      `${LODY_EXTENSION_METHODS.sessionUnarchive}:v2-p3-sess`,
    ]);
  });

  it('handles V2 prompt receipt ordering, pre-insert auth refusal, mid-turn steerPrompt, background work, child subagent, and $/cancel_request', async () => {
    const allowFinishTurn = createDeferred<void>();
    const runningObserved = createDeferred<void>();
    const idleClearedObserved = createDeferred<void>();
    const permissionStarted = createDeferred<void>();
    const cancelPermController = new AbortController();
    let promptCallCount = 0;
    let promptErrorMode: 'none' | 'refuse_steer' | 'require_auth' = 'none';
    let permissionOutcomeObserved: string | undefined;
    let agentTurnTask: Promise<void> = Promise.resolve();
    const eventsOrder: string[] = [];

    const v2StreamingAgent = v2
      .agent({ name: 'streaming-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'streaming-v2', version: '2.0.0' },
        capabilities: { session: { prompt: { image: {}, embeddedContext: {}, skill: {} } } },
        authMethods: [{ methodId: 'oauth', name: 'Sign in with OAuth' }],
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-live' }))
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        if (promptErrorMode === 'refuse_steer') {
          throw v2.RequestError.invalidRequest('Turn just closed before steer arrived');
        }
        if (promptErrorMode === 'require_auth') {
          throw new v2.RequestError(-32000, 'Authentication required');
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
                sessionUpdate: 'subagent_update',
                sessionId: 'child-sess-1',
                title: 'Explorer Subagent',
                state: { state: 'running' },
                capabilities: { cancel: {} },
              },
            });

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
            permissionOutcomeObserved = (await permPromise).outcome.outcome;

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
        expect(params.idempotencyKey).toBeTruthy();
        return { messageId: 'u-steer-2' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const nativeWorkLog: NativeAgentWork[] = [];
    const subagentRunningObserved = createDeferred<void>();
    await withTestClient(
      v2StreamingAgent,
      {
        sessionId: 'lody-v2-turn' as SessionId,
        onUpdateMessage: (u) => {
          if (u.update.sessionUpdate === 'agent_message_chunk') {
            eventsOrder.push('assistant_chunk');
          }
        },
        onNativeWorkChanged: (w) => {
          nativeWorkLog.push(w);
          if (w === 'running') {
            if (nativeWorkLog.length === 1) runningObserved.resolve();
            else subagentRunningObserved.resolve();
          }
          if (w === null) idleClearedObserved.resolve();
        },
        onRequestPermission: async () => {
          permissionStarted.resolve();
          return await new Promise<never>(() => {});
        },
      },
      async ({ client, clientStream, agentConn }) => {
        await client.startSession(clientStream, '/workspace');
        expect(client.supportsAcknowledgedSteer()).toBe(true);

        const insertedReceiptSeen = createDeferred<void>();
        const fgTurn = client.prompt(
          'v2-live' as ACPSessionId,
          [{ type: 'text', text: 'initial user prompt' }],
          {
            onSubmissionOutcome: (outcome) => {
              eventsOrder.push(
                `outcome:${outcome.status}:${'messageId' in outcome ? outcome.messageId : ''}`
              );
              insertedReceiptSeen.resolve();
            },
          }
        );

        await insertedReceiptSeen.promise;
        expect(eventsOrder).toEqual(['outcome:inserted:u-1']);
        await runningObserved.promise;
        expect(client.getNativeWork()).toBe('running');

        /** Mid-turn V2 steer via standard `session/prompt`. */
        const steerVerdict = await client.steerPrompt('v2-live' as ACPSessionId, [
          { type: 'text', text: 'also check cancellation' },
        ]).outcome;
        expect(steerVerdict.outcome).toBe('applied');
        if (steerVerdict.outcome === 'applied') steerVerdict.application.release();

        /** Provable V2 steer refusal (`-32600`) maps to `not-applied`. */
        promptErrorMode = 'refuse_steer';
        const refusedVerdict = await client.steerPrompt('v2-live' as ACPSessionId, [
          { type: 'text', text: 'too late' },
        ]).outcome;
        expect(refusedVerdict.outcome).toBe('not-applied');
        if (refusedVerdict.outcome === 'not-applied') {
          expect(refusedVerdict.error).toBeInstanceOf(AgentSteerNotDeliveredError);
        }

        allowFinishTurn.resolve();
        await agentTurnTask;
        const completed = await fgTurn;
        expect(completed?.stopReason).toBe('end_turn');
        expect(eventsOrder).toEqual(['outcome:inserted:u-1', 'assistant_chunk']);
        expect(permissionOutcomeObserved).toBe('cancelled');

        expect(client.getNativeWork()).toBe('background');
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-live',
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            background: [
              { type: 'terminal', terminalId: 'bg-term-1' },
              { type: 'subagent', sessionId: 'child-sess-1' },
            ],
          },
        });
        await subagentRunningObserved.promise;
        expect(client.getNativeWork()).toBe('running');

        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-live',
          update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
        });
        await idleClearedObserved.promise;
        expect(nativeWorkLog).toEqual(['running', 'background', 'running', null]);

        /** Pre-insertion auth refusal (`-32000`) raises `AcpAuthenticationRequiredError` with verdict. */
        promptErrorMode = 'require_auth';
        const authOutcomes: unknown[] = [];
        const caughtAuthError = await client
          .prompt('v2-live' as ACPSessionId, [{ type: 'text', text: 'needs auth' }], {
            onSubmissionOutcome: (o) => authOutcomes.push(o),
          })
          .catch((e: unknown) => e);
        expect(caughtAuthError).toBeInstanceOf(AcpAuthenticationRequiredError);
        expect(getSubmissionOutcomeFromError(caughtAuthError)).toMatchObject({
          status: 'rejected_before_insert',
          code: -32000,
          isAuthRequired: true,
        });
        expect(authOutcomes).toEqual([
          expect.objectContaining({ status: 'rejected_before_insert', code: -32000 }),
        ]);

        promptErrorMode = 'refuse_steer';
        const caughtInvalidRequest = await client
          .prompt('v2-live' as ACPSessionId, [{ type: 'text', text: 'overlapped prompt' }])
          .catch((e: unknown) => e);
        expect(caughtInvalidRequest).toBeInstanceOf(AgentPromptRejectedBeforeInsertError);
        const parsedInvalidRequest = parseACPError(caughtInvalidRequest);
        expect(parsedInvalidRequest).toMatchObject({
          code: -32600,
          message: 'Turn just closed before steer arrived',
        });
        expect(getACPErrorUserMessage(parsedInvalidRequest!)).toBe(
          'Turn just closed before steer arrived'
        );
        expect(mapACPErrorToFailureReason(parsedInvalidRequest!)).toBe('acp_invalid_request');
        expect(formatErrorMessage(caughtInvalidRequest)).toBe(
          'Turn just closed before steer arrived'
        );
      }
    );
  });

  it('settles V2 prompt and updates getNativeWork even when onNativeWorkChanged throws on root state_update', async () => {
    const turnInserted = createDeferred<void>();
    const agent = v2
      .agent({ name: 'v2-callback-throw', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'v2-callback-throw', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-throw-sess' }))
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'u-throw-1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      agent,
      {
        sessionId: 'lody-v2-callback-throw' as SessionId,
        onNativeWorkChanged: (work) => {
          if (work === 'background') {
            throw new Error('native work listener failure');
          }
        },
      },
      async ({ client, clientStream, agentConn }) => {
        await client.startSession(clientStream, '/workspace');

        const promptPromise = client.prompt(
          'v2-throw-sess' as ACPSessionId,
          [{ type: 'text', text: 'run' }],
          {
            onSubmissionOutcome: (outcome) => {
              if (outcome.status === 'inserted') turnInserted.resolve();
            },
          }
        );
        await turnInserted.promise;

        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-throw-sess',
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
            background: [{ type: 'terminal', terminalId: 'bg-1' }],
          },
        });

        const result = await promptPromise;
        expect(result?.stopReason).toBe('end_turn');
        expect(client.getNativeWork()).toBe('background');
      }
    );
  });

  it.each([
    { detail: 'Keyed prompts are not supported', retriesWithoutKey: true },
    { detail: 'Invalid prompt content', retriesWithoutKey: false },
    { detail: 'Connection closed before a receipt', retriesWithoutKey: false, disconnect: true },
  ])(
    'only resends before insertion when the peer rejects keyed prompts ($detail)',
    async ({ detail, retriesWithoutKey, disconnect }) => {
      const sessionId = asAgentWireSessionId('prompt-session');
      const prompt = [{ type: 'text' as const, text: 'Inspect the current status' }];
      const meta = { 'example.test/context': 'preserve this metadata' };
      const received: v2.PromptRequest[] = [];
      let closeConnection: (() => void) | undefined;
      const agent = v2
        .agent({ name: 'prompt-peer', version: '1.0.0' })
        .onRequest(v2.methods.agent.initialize, async () => ({
          protocolVersion: 2,
          info: { name: 'prompt-peer', version: '1.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2.methods.agent.session.prompt, async ({ params }) => {
          received.push(params);
          if (disconnect) closeConnection?.();
          if (params.idempotencyKey !== undefined) throw v2.RequestError.invalidParams(detail);
          return { messageId: 'accepted-message' };
        });

      const { clientStream, agentStream } = createDuplexStreams();
      const agentConn = agent.connect(agentStream);
      try {
        await withStandaloneNegotiatedConnection(clientStream, 'lody-test', async (handshake) => {
          if (handshake.protocolVersion !== 2) throw new Error('Expected ACP v2');
          closeConnection = () => handshake.connection.close(new Error('Transport interrupted'));
          const lodyCapabilities = {};
          const ports = assembleV2SessionPorts({
            connection: handshake.connection,
            capabilities: mapV2NegotiatedCapabilities({
              initResponse: handshake.initResponse,
              lodyCapabilities,
            }),
            lodyCapabilities,
          });
          const outcome = await ports.submitPrompt({
            sessionId,
            content: prompt,
            idempotencyKey: 'submission-key',
            deliveryIntent: 'prompt',
            meta,
          });
          const request = { sessionId, prompt, _meta: meta };
          if (retriesWithoutKey) {
            expect(outcome).toEqual({ status: 'inserted', messageId: 'accepted-message' });
            expect(received).toEqual([{ ...request, idempotencyKey: 'submission-key' }, request]);
          } else {
            expect(outcome).toMatchObject(
              disconnect
                ? { status: 'transport_ambiguous' }
                : { status: 'rejected_before_insert', code: -32602 }
            );
            expect(received).toEqual([{ ...request, idempotencyKey: 'submission-key' }]);
          }
        });
      } finally {
        agentConn.close();
      }
    }
  );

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
        capabilities: { session: { mcp: { acp: {} } } },
      }))
      .onRequest(v2.methods.agent.session.new, async ({ params }) => {
        mountedServers = params.mcpServers;
        return { sessionId: 'v2-mcp-sess' };
      })
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        const acpServer = mountedServers.find(v2.isMcpServerAcp);
        if (!acpServer) throw new Error('Expected built-in Lody MCP server mounted with type=acp');
        await mcpCaller.request(
          client,
          acpServer.serverId,
          'tools/call',
          { name: 'lody_catalog', arguments: { action: 'projects' } },
          { sessionId: params.sessionId, onNotification: (n) => receivedNotifications.push(n) }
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
        await client.notify(v2.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        });
        return { messageId: 'u-mcp' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const hostToken = 'test-host-token';
    try {
      await withTestClient(
        sandboxedAgent,
        {
          sessionId: 'lody-mcp-bridge' as SessionId,
          workspaceId: 'ws-123' as WorkspaceId,
          machineId: 'mach-456' as MachineId,
          mcpHttpEndpointOverride: () => ({
            url: `http://127.0.0.1:${port}/mcp`,
            token: hostToken,
          }),
        },
        async ({ client, clientStream }) => {
          await client.startSession(clientStream, '/sandbox/project');
          expect(mountedServers).toEqual([expect.objectContaining({ type: 'acp', name: 'lody' })]);
          const promptRes = await client.prompt('v2-mcp-sess' as ACPSessionId, [
            { type: 'text', text: 'call mcp' },
          ]);
          expect(promptRes?.stopReason).toBe('end_turn');
        }
      );

      const expectedMcpAuthorization = [
        'Bearer',
        deriveLodyMcpHttpSessionToken(hostToken, {
          sessionId: 'lody-mcp-bridge',
          workspaceId: 'ws-123',
          machineId: 'mach-456',
          workdir: '/sandbox/project',
        }),
      ].join(' ');
      expect(observedHeaders).toHaveLength(1);
      expect(observedHeaders[0]).toMatchObject({
        authorization: expectedMcpAuthorization,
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
        { method: 'notifications/progress', params: { step: 'querying-out-of-process-host' } },
      ]);
      expect(spoofedErrorCode).toBe(-32602);
    } finally {
      await new Promise<void>((resolve) => {
        httpHost.closeAllConnections();
        httpHost.close(() => resolve());
      });
    }
  });

  it('supports standalone sessionless V2 archive and rate-limit queries', async () => {
    const standaloneLog: string[] = [];
    const standaloneV2Agent = v2
      .agent({ name: 'standalone-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'standalone-v2', version: '2.0.0' },
        capabilities: {
          session: { archive: {} },
          _meta: { 'ai.lody/rate_limits': { version: 1, query: true } },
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
      expect(
        await initializeAndSetStandaloneSessionArchived(archivePair.clientStream, {
          nativeSessionId: 'native-s-42',
          archived: true,
          shouldApply: async () => true,
        })
      ).toBe('native');
    } finally {
      archiveConn.close();
    }

    const quotaPair = createDuplexStreams();
    const quotaConn = standaloneV2Agent.connect(quotaPair.agentStream);
    try {
      const snapshot = await initializeAndQueryAcpRateLimits(quotaPair.clientStream);
      expect(snapshot.rateLimits).toEqual([
        expect.objectContaining({ limitId: '5h', scope: { providerId: 'synthetic' } }),
      ]);
    } finally {
      quotaConn.close();
    }

    expect(standaloneLog).toEqual(['v2:archive:native-s-42', 'ext:rate_limits']);
  });

  it('resolves bare stdio MCP commands via PATH before V2 session/new and emits configWarning for unresolvable or relative commands', async () => {
    const tempBin = await mkdtemp(path.join(os.tmpdir(), 'lody-v2-stdio-mcp-'));
    const previousPath = process.env.PATH;
    try {
      const binName = process.platform === 'win32' ? 'fake-nmem.cmd' : 'fake-nmem';
      const binPath = path.join(tempBin, binName);
      await writeFile(binPath, '#!/bin/sh\nexit 0\n', 'utf8');
      if (process.platform !== 'win32') await chmod(binPath, 0o755);
      process.env.PATH = `${tempBin}${path.delimiter}${previousPath ?? ''}`;

      let receivedServers: v2.McpServer[] = [];
      const agent = v2
        .agent({ name: 'codex-v2', version: '2.0.0' })
        .onRequest(v2.methods.agent.initialize, async () => ({
          protocolVersion: 2,
          info: { name: 'codex-v2', version: '2.0.0' },
          capabilities: { session: { mcp: { stdio: {}, http: {} } } },
        }))
        .onRequest(v2.methods.agent.session.new, async ({ params }) => {
          receivedServers = params.mcpServers;
          return { sessionId: 'v2-stdio-sess' };
        });

      const warnings: Array<{ message: string; source?: string }> = [];
      await withTestClient(
        agent,
        {
          sessionId: 'sess-v2-stdio-mcp' as SessionId,
          onAgentWarning: (warning) => warnings.push(warning),
          loadExternalMcpServers: async () => () => ({
            servers: [
              { name: 'nowledge-mem', command: 'fake-nmem', args: ['serve'], env: [] },
              { name: 'missing-nmem', command: 'definitely-missing-nmem-cmd', args: [], env: [] },
              { name: 'relative-nmem', command: './bin/nmem', args: [], env: [] },
            ],
            problems: [],
          }),
        },
        async ({ client, clientStream }) => {
          await client.startSession(clientStream, '/workspace');
        }
      );

      expect(receivedServers).toEqual([
        expect.objectContaining({
          type: 'stdio',
          name: 'nowledge-mem',
          command: expect.stringMatching(
            process.platform === 'win32' ? /fake-nmem\.cmd$/i : /\/fake-nmem$/
          ),
          args: ['serve'],
        }),
      ]);
      expect(warnings).toEqual([
        expect.objectContaining({
          source: 'configWarning',
          message: expect.stringContaining('missing-nmem'),
        }),
        expect.objectContaining({
          source: 'configWarning',
          message: expect.stringContaining('relative-nmem'),
        }),
      ]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(tempBin, { recursive: true, force: true });
    }
  });
});

describe('V2 event mapper & legacy compat pure unit invariants', () => {
  it('maps session_message_chunk with role session_message and preserves multi-file diffs without duplicating patches', () => {
    const scope = rootSessionScope(asAgentWireSessionId('v2-unit-1'));

    const sessionMsgEvents = mapV2SessionNotification(
      {
        sessionId: 'v2-unit-1',
        update: {
          sessionUpdate: 'session_message_chunk',
          messageId: 'sm-1',
          content: { type: 'text', text: 'System notice' },
        },
      },
      () => scope
    );
    expect(sessionMsgEvents).toEqual([
      {
        kind: 'message_chunk',
        scope,
        role: 'session_message',
        messageId: 'sm-1',
        block: { type: 'text', text: 'System notice' },
      },
    ]);

    const multiFileUpdate: v2.UpdateSessionNotification = {
      sessionId: 'v2-unit-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-diff-1',
        title: 'Edit two files',
        content: [
          {
            type: 'diff',
            changes: [
              { operation: 'add', path: 'src/a.ts' },
              { operation: 'modify', path: 'src/b.ts' },
            ],
            patch: { format: 'git', text: 'diff --git a/src/a.ts b/src/a.ts' },
          },
        ],
      },
    };

    const domainDiffEvents = mapV2SessionNotification(multiFileUpdate, () => scope);
    expect(domainDiffEvents).toEqual([
      expect.objectContaining({
        kind: 'tool_call_upserted',
        content: [
          {
            type: 'diff',
            diff: {
              kind: 'git_patch',
              patch: 'diff --git a/src/a.ts b/src/a.ts',
              changes: [
                { type: 'create', path: 'src/a.ts', newText: '' },
                { type: 'modify', path: 'src/b.ts', oldText: '', newText: '' },
              ],
            },
          },
        ],
      }),
    ]);

    const store = createAcpEntityStore();
    setRootWireSession(store, asAgentWireSessionId('v2-unit-1'));
    const transitions = domainDiffEvents.map((ev) => applyDomainEventToEntityStore(store, ev));
    const legacyProjected = projectEntityTransitionsToLegacyNotifications(transitions, 'v2-unit-1');
    // A patch has no full file text: the legacy projection must not turn it (or
    // the empty change placeholders) into a whole-file diff. The completed tool
    // result's exact details.oldText/newText is the only safe source.
    expect(legacyProjected).toHaveLength(1);
    expect(legacyProjected[0]?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      _meta: {
        [V2_LEGACY_DIFFS_META_KEY]: [
          {
            kind: 'git_patch',
            patch: 'diff --git a/src/a.ts b/src/a.ts',
            changes: [
              { type: 'create', path: 'src/a.ts', newText: '' },
              { type: 'modify', path: 'src/b.ts', oldText: '', newText: '' },
            ],
          },
        ],
      },
    });
    expect(legacyProjected[0]?.update).not.toHaveProperty('content');
  });

  it('projects exact edit details to a legacy diff instead of the v2 git patch', () => {
    const scope = rootSessionScope(asAgentWireSessionId('v2-unit-exact-diff'));
    const update: v2.UpdateSessionNotification = {
      sessionId: 'v2-unit-exact-diff',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-exact-diff',
        title: 'Edit src/a.ts',
        content: [
          {
            type: 'diff',
            changes: [{ operation: 'modify', path: 'src/a.ts' }],
            patch: { format: 'git', text: 'diff --git a/src/a.ts b/src/a.ts' },
          },
        ],
        rawOutput: {
          details: {
            path: 'src/a.ts',
            absolutePath: 'src/a.ts',
            oldText: 'before\n',
            newText: 'after\n',
          },
        },
      },
    };

    const events = mapV2SessionNotification(update, () => scope);
    const store = createAcpEntityStore();
    setRootWireSession(store, asAgentWireSessionId('v2-unit-exact-diff'));
    const transitions = events.map((event) => applyDomainEventToEntityStore(store, event));
    const projected = projectEntityTransitionsToLegacyNotifications(
      transitions,
      'v2-unit-exact-diff'
    );

    expect(projected).toEqual([
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          content: [
            {
              type: 'diff',
              path: 'src/a.ts',
              oldText: 'before\n',
              newText: 'after\n',
            },
          ],
        }),
      }),
    ]);
    expect(
      (projected[0]?.update as { _meta?: Record<string, unknown> })?._meta?.[
        V2_LEGACY_DIFFS_META_KEY
      ]
    ).toBeUndefined();
  });

  it('projects exact write details with a null pre-image as a create diff', () => {
    const scope = rootSessionScope(asAgentWireSessionId('v2-unit-exact-create'));
    const update: v2.UpdateSessionNotification = {
      sessionId: 'v2-unit-exact-create',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-exact-create',
        title: 'Write src/new.ts',
        content: [
          {
            type: 'diff',
            changes: [{ operation: 'add', path: 'src/new.ts' }],
            patch: { format: 'git', text: 'diff --git a/src/new.ts b/src/new.ts' },
          },
        ],
        rawOutput: {
          details: {
            path: 'src/new.ts',
            absolutePath: 'src/new.ts',
            oldText: null,
            newText: 'export const value = 1;\n',
          },
        },
      },
    };

    const events = mapV2SessionNotification(update, () => scope);
    const store = createAcpEntityStore();
    setRootWireSession(store, asAgentWireSessionId('v2-unit-exact-create'));
    const transitions = events.map((event) => applyDomainEventToEntityStore(store, event));
    const projected = projectEntityTransitionsToLegacyNotifications(
      transitions,
      'v2-unit-exact-create'
    );

    expect(projected).toEqual([
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          content: [
            {
              type: 'diff',
              path: 'src/new.ts',
              oldText: null,
              newText: 'export const value = 1;\n',
            },
          ],
        }),
      }),
    ]);
  });

  const createTerminalHistory = async () => {
    const sessionId = 'v2-commands';
    const repo: Pick<LoroRepo, 'getDocMeta'> = { getDocMeta: async () => undefined };
    const doc = new SessionDocument(
      repo as LoroRepo,
      sessionId as SessionId,
      async () => {},
      createSilentLogger()
    );
    composeTestSessionDoc(doc);
    onTestFinished(() => doc.destroy());
    const backend = await createSessionBackend(doc, { historyBackend: 'loro' });
    const store = createAcpEntityStore();
    setRootWireSession(store, asAgentWireSessionId(sessionId));
    const send = async (update: v2.UpdateSessionNotification['update'], target = sessionId) => {
      const events = mapV2SessionNotification({ sessionId: target, update }, (sid) =>
        resolveEntitySessionScope(store, asAgentWireSessionId(sid))
      );
      const transitions = events.map((event) => applyDomainEventToEntityStore(store, event));
      for (const notification of projectEntityTransitionsToLegacyNotifications(
        transitions,
        sessionId
      )) {
        await handleACPUpdateMessage(doc, notification, {
          backend,
          targetAssistantEntryId: 'turn-1',
        });
      }
    };
    const items = () => doc.sessionData.history.readAll().flatMap((turn) => turn.items);
    return { send, items };
  };

  it('summarizes the successful V2 command while retaining an interrupted child with the same IDs', async () => {
    const { send, items } = await createTerminalHistory();
    const command = 'export BUILD=1; npm test';
    const terminalId = 'term';
    const toolCallId = 'shell';
    await send({
      sessionUpdate: 'subagent_update',
      sessionId: 'child',
      title: 'Checks',
      state: { state: 'running', background: [] },
    });
    for (const target of ['v2-commands', 'child']) {
      await send({ sessionUpdate: 'terminal_update', terminalId, command }, target);
      await send(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: command,
          kind: 'execute',
          name: 'exec_command',
          status: 'in_progress',
          rawInput: { command },
          content: [{ type: 'terminal', terminalId }],
        },
        target
      );
    }
    for (const target of ['child', 'v2-commands']) {
      await send(
        {
          sessionUpdate: 'terminal_update',
          terminalId,
          output: { data: Buffer.from(target).toString('base64') },
          exitStatus: { exitCode: 0, signal: target === 'child' ? 'SIGTERM' : null },
        },
        target
      );
      await send({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' }, target);
    }
    const root = items().find((item) => item.type === 'tool_call');
    expect(root).toMatchObject({ title: '… npm test', status: 'completed' });
    expect(root?.content).toBeUndefined();
    const child = items().find((item) => item.type === 'subagent_task');
    expect(child).toMatchObject({
      run: {
        items: [
          {
            toolCallId,
            content: [
              { type: 'terminal_command', command },
              { type: 'terminal_output', output: 'child', exitStatus: { signal: 'SIGTERM' } },
            ],
          },
        ],
      },
    });
  });

  it('keeps one history row per command when V2 announces terminals before their tools', async () => {
    const { send, items } = await createTerminalHistory();
    const command = 'npm test';
    // Codex sends terminal metadata first. Identical commands can run concurrently.
    for (const [terminalId, toolCallId] of [
      ['a', 'a'],
      ['term-b', 'b'],
    ] as const) {
      await send({ sessionUpdate: 'terminal_update', terminalId, command, cwd: '/repo' });
      await send({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        title: command,
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command },
        content: [{ type: 'terminal', terminalId }],
      });
    }
    expect(items()).toMatchObject([
      { toolCallId: 'a', status: 'in_progress' },
      { toolCallId: 'b', status: 'in_progress' },
    ]);
    await send({
      sessionUpdate: 'terminal_update',
      terminalId: 'term-b',
      exitStatus: { exitCode: 1 },
    });
    await send({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed' });
    await send({
      sessionUpdate: 'terminal_update',
      terminalId: 'a',
      output: { data: Buffer.from('ok').toString('base64') },
      exitStatus: { exitCode: 0 },
    });
    await send({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' });
    expect(items()).toMatchObject([
      {
        toolCallId: 'a',
        title: command,
        status: 'completed',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'terminal_output', output: 'ok' }),
        ]),
      },
      { toolCallId: 'b', title: command, status: 'failed' },
    ]);
  });

  it('keeps the command and exit status for V2 terminals without a tool call', async () => {
    const { send, items } = await createTerminalHistory();
    const terminalId = 'standalone';
    await send({ sessionUpdate: 'terminal_update', terminalId, command: 'echo ok' });
    await send({
      sessionUpdate: 'terminal_output_chunk',
      terminalId,
      data: Buffer.from('ok').toString('base64'),
    });
    expect(items()).toMatchObject([{ title: 'echo ok', kind: 'execute', status: 'in_progress' }]);
    await send({ sessionUpdate: 'terminal_update', terminalId, exitStatus: { exitCode: 0 } });
    expect(items()).toMatchObject([
      {
        title: 'echo ok',
        status: 'completed',
        content: [{ type: 'terminal_output', output: 'ok', exitStatus: { exitCode: 0 } }],
      },
    ]);
  });

  it('projects V2 streaming UTF-8 terminals, subagents, compaction, and user-echo dedup into backwards-compatible Loro history', () => {
    const store = createAcpEntityStore();
    const rootId = 'sess-v2-fidelity';
    setRootWireSession(store, asAgentWireSessionId(rootId));
    registerSubmittedUserMessageId(store, asAgentWireSessionId(rootId), 'user-echo-1');

    const resolveScope = (sid: string) =>
      resolveEntitySessionScope(store, asAgentWireSessionId(sid));

    const feed = (
      notification: v2.UpdateSessionNotification
    ): readonly AcpSessionNotification[] => {
      const events = mapV2SessionNotification(notification, resolveScope);
      const transitions = events.map((ev) => applyDomainEventToEntityStore(store, ev));
      return projectEntityTransitionsToLegacyNotifications(transitions, rootId);
    };

    const fullUtf8 = Buffer.from('完成🚀', 'utf8');
    const chunkA = fullUtf8.subarray(0, 4).toString('base64');
    const chunkB = fullUtf8.subarray(4).toString('base64');

    const notifications: AcpSessionNotification[] = [
      // 1. Live echoed user_message matching session/prompt messageId -> suppressed
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'user_message',
          messageId: 'user-echo-1',
          content: [{ type: 'text', text: 'do not duplicate me' }],
        },
      }),
      // 2. Streaming UTF-8 terminal linked to a tool call
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-run',
          title: 'Run tests',
          kind: 'execute',
          status: 'in_progress',
          content: [{ type: 'terminal', terminalId: 'term-v2' }],
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'terminal_output_chunk',
          terminalId: 'term-v2',
          data: chunkA,
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'terminal_output_chunk',
          terminalId: 'term-v2',
          data: chunkB,
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'terminal_update',
          terminalId: 'term-v2',
          exitStatus: { exitCode: 0, signal: null },
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-run',
          status: 'completed',
        },
      }),
      // 3. V2 native subagent + child assistant output
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-v2-1',
          title: 'Explorer',
          description: 'Inspect repository',
          state: { state: 'running', background: [] },
        },
      }),
      ...feed({
        sessionId: 'child-v2-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'child-msg-1',
          content: { type: 'text', text: 'Found 3 files.' },
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-v2-1',
          state: { state: 'idle', stopReason: 'end_turn', background: [] },
        },
      }),
      // 4. V2 native compaction
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'compaction_update',
          compactionId: 'cmp-v2',
          status: 'in_progress',
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: 'cmp-v2',
          content: { type: 'text', text: 'Compacted earlier turns.' },
        },
      }),
      ...feed({
        sessionId: rootId,
        update: {
          sessionUpdate: 'compaction_update',
          compactionId: 'cmp-v2',
          status: 'completed',
        },
      }),
    ];

    expect(notifications.some((n) => n.update.sessionUpdate === 'user_message_chunk')).toBe(false);

    const history = applyNotificationOnHistory(
      [
        {
          id: 'turn-v2-1',
          role: 'assistant',
          items: [],
          timestamp: '2026-12-03T00:00:00.000Z',
          fileDiff: [],
        },
      ],
      notifications,
      undefined,
      { targetAssistantEntryId: 'turn-v2-1' }
    );
    const items = history.flatMap((entry) => entry.items ?? []);

    // Terminal output materialized with intact UTF-8 (zero U+FFFD)
    const runTool = items.find((i) => i.type === 'tool_call' && i.toolCallId === 'tc-run');
    expect(runTool).toMatchObject({
      type: 'tool_call',
      toolCallId: 'tc-run',
      status: 'completed',
      content: expect.arrayContaining([
        expect.objectContaining({
          type: 'terminal_output',
          output: '完成🚀',
          exitStatus: { exitCode: 0, signal: null },
        }),
      ]),
    });

    // Subagent projected into existing subagent_task without UI changes
    const subagent = items.find((i) => i.type === 'subagent_task' && i.taskId === 'child-v2-1');
    expect(subagent).toMatchObject({
      type: 'subagent_task',
      taskId: 'child-v2-1',
      status: 'completed',
      run: expect.objectContaining({
        snapshot: expect.objectContaining({ name: 'Explorer', state: 'completed' }),
        items: [expect.objectContaining({ type: 'text', text: 'Found 3 files.' })],
      }),
    });

    // Compaction projected into existing context_compaction activity tool call
    const compaction = items.find(
      (i) => i.type === 'tool_call' && i.toolCallId === 'compaction:cmp-v2'
    );
    expect(compaction).toMatchObject({
      type: 'tool_call',
      toolCallId: 'compaction:cmp-v2',
      activityKind: 'context_compaction',
      status: 'completed',
    });
  });

  it('unblocks an in-flight V2 turn, marks active V2 subagents disconnected, and disconnects transport on unexpected process exit', async () => {
    const { clientStream, agentStream } = createDuplexStreams();
    const notifications: AcpSessionNotification[] = [];
    let markSubagentActive = () => {};
    const subagentActiveReady = new Promise<void>((resolve) => {
      markSubagentActive = resolve;
    });
    let markSubagentDisconnected = () => {};
    const subagentDisconnectedReady = new Promise<void>((resolve) => {
      markSubagentDisconnected = resolve;
    });

    const crashAgent = v2
      .agent({ name: 'v2-crash-peer', version: '1.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'v2-crash-peer', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-crash-sess' }))
      .onRequest(v2.methods.agent.session.prompt, async ({ client: peerClient }) => {
        // Announce an active V2 subagent, then never send state_update(idle) (simulating sudden crash).
        void peerClient.notify(v2.methods.client.session.update, {
          sessionId: 'v2-crash-sess',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'v2-crash-child',
            title: 'Worker',
            state: { state: 'running', background: [] },
          },
        });
        return { messageId: 'msg-crash-1' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const agentConn = crashAgent.connect(agentStream);

    const client = new AgentClient({
      sessionId: 'lody-crash-test' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: (n) => {
        notifications.push(n);
        if (n.update.sessionUpdate === 'subagent_event' && n.update.event.type === 'snapshot') {
          if (n.update.event.snapshot.state === 'running') {
            markSubagentActive();
          }
          if (n.update.event.snapshot.reason?.code === 'disconnected') {
            markSubagentDisconnected();
          }
        }
      },
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    try {
      await client.startSession(clientStream, '/tmp');
      expect(client.isCreated()).toBe(true);

      let markInserted = () => {};
      const insertedReady = new Promise<void>((resolve) => {
        markInserted = resolve;
      });
      const promptPromise = client.prompt(
        'v2-crash-sess' as ACPSessionId,
        [{ type: 'text', text: 'run' }],
        {
          onSubmissionOutcome: (outcome) => {
            if (outcome.status === 'inserted') markInserted();
          },
        }
      );

      await Promise.all([insertedReady, subagentActiveReady]);
      // Simulate unexpected OS child death while stream stdout is still held open by a grandchild.
      client.handleUnexpectedProcessExit(null, 'SIGKILL');

      await expect(promptPromise).rejects.toThrow(
        /ACP connection closed: agent process terminated by signal SIGKILL/
      );
      expect(client.isCreated()).toBe(false);

      await subagentDisconnectedReady;
      expect(notifications).toContainEqual(
        expect.objectContaining({
          sessionId: 'v2-crash-sess',
          update: expect.objectContaining({
            sessionUpdate: 'subagent_event',
            event: expect.objectContaining({
              runId: 'v2-crash-child',
              type: 'snapshot',
              snapshot: expect.objectContaining({
                state: 'unknown',
                outputIncomplete: true,
                reason: { code: 'disconnected' },
              }),
            }),
          }),
        })
      );
      await client.shutdownRuntime();
    } finally {
      agentConn.close();
    }
  });

  it('routes Codex and other ACP v2 setSessionMode calls through session/set_config_option and propagates rejections', async () => {
    let activeMode = 'agent';
    const modeOptions = () => [
      {
        configId: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select' as const,
        currentValue: activeMode,
        options: [
          { value: 'read-only', name: 'Read-only' },
          { value: 'agent', name: 'Agent' },
          { value: 'agent-full-access', name: 'Agent (full access)' },
        ],
      },
    ];

    const codexV2Agent = v2
      .agent({ name: 'codex-acp', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'codex-acp', title: 'Codex', version: '2.0.0' },
        capabilities: { session: { options: {} } },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({
        sessionId: 'codex-v2-sess',
        configOptions: modeOptions(),
      }))
      .onRequest(v2.methods.agent.session.setConfigOption, async ({ params }) => {
        if (
          params.configId !== 'mode' ||
          params.type !== 'id' ||
          !['read-only', 'agent', 'agent-full-access'].includes(params.value)
        ) {
          throw v1.RequestError.invalidParams(
            undefined,
            `Unsupported mode: ${String(params.value)}`
          );
        }
        activeMode = params.value;
        return { configOptions: modeOptions() };
      })
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'm-1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      codexV2Agent,
      {
        sessionId: 'lody-codex-v2-mode' as SessionId,
        agentConfig: { cliType: 'builtin', agentType: 'codex' },
      },
      async ({ client, clientStream, clientSentMessages }) => {
        await client.startSession(clientStream, '/workspace');
        expect(client.getProtocolVersion()).toBe(2);

        await client.setSessionMode('codex-v2-sess' as ACPSessionId, 'agent-full-access');
        expect(activeMode).toBe('agent-full-access');
        expect(client.getConfigOptions()).toContainEqual(
          expect.objectContaining({ id: 'mode', currentValue: 'agent-full-access' })
        );
        expect(
          clientSentMessages.some((msg) => 'method' in msg && msg.method === 'session/set_mode')
        ).toBe(false);

        await expect(
          client.setSessionMode('codex-v2-sess' as ACPSessionId, 'unsupported-mode')
        ).rejects.toThrow(/Unsupported mode|Invalid params/i);
        expect(activeMode).toBe('agent-full-access');
      }
    );

    const noModeV2Agent = v2
      .agent({ name: 'no-mode-v2', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'no-mode-v2', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({
        sessionId: 'no-mode-sess',
        configOptions: [],
      }))
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'm-1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      noModeV2Agent,
      {
        sessionId: 'lody-v2-no-mode' as SessionId,
        agentConfig: { cliType: 'builtin', agentType: 'claude' },
      },
      async ({ client, clientStream }) => {
        await client.startSession(clientStream, '/workspace');
        await expect(
          client.setSessionMode('no-mode-sess' as ACPSessionId, 'bypassPermissions')
        ).rejects.toThrow(/ACP_MODE_SWITCH_UNSUPPORTED/);
      }
    );
  });

  it('sends _meta.lody.sessionConfig alongside ordered V2 configOptions on new/resume/fork and splits legacy Codex model[effort]', async () => {
    const seenResumes: v2.ResumeSessionRequest[] = [];
    const seenSetConfigs: v2.SetSessionConfigOptionRequest[] = [];
    let currentModel = 'gpt-6.2-sol';
    let currentEffort = 'medium';

    const buildOptions = (): v2.SessionConfigOption[] => [
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'gpt-6.2-sol', name: '6.2 Sol' },
          { value: 'gpt-6.2-astra', name: '6.2 Astra' },
        ],
      },
      {
        configId: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: currentEffort,
        options:
          currentModel === 'gpt-6.2-astra'
            ? [
                { value: 'medium', name: 'Medium' },
                { value: 'xhigh', name: 'XHigh' },
              ]
            : [{ value: 'medium', name: 'Medium' }],
      },
      {
        configId: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'agent-full-access',
        options: [
          { value: 'agent', name: 'Agent' },
          { value: 'agent-full-access', name: 'Agent (full access)' },
        ],
      },
    ];

    const codexV2Agent = v2
      .agent({ name: 'codex-acp', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'codex-acp', title: 'Codex', version: '2.0.0' },
        capabilities: { session: { options: {}, fork: {} } },
      }))
      .onRequest(v2.methods.agent.session.options, async () => ({
        configOptions: buildOptions(),
        _meta: {
          lody: {
            modelCapabilities: {
              version: 1,
              models: {
                'gpt-6.2-sol': { effortValues: ['medium'], fastMode: false },
                'gpt-6.2-astra': { effortValues: ['medium', 'xhigh'], fastMode: true },
              },
            },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.resume, async ({ params }) => {
        seenResumes.push(params);
        for (const entry of params.configOptions ?? []) {
          if (entry.configId === 'model' && entry.type === 'id') currentModel = entry.value;
          if (entry.configId === 'reasoning_effort' && entry.type === 'id') {
            currentEffort = entry.value;
          }
        }
        return { configOptions: buildOptions() };
      })
      .onRequest(v2.methods.agent.session.setConfigOption, async ({ params }) => {
        seenSetConfigs.push(params);
        if (params.configId === 'model' && params.type === 'id') currentModel = params.value;
        if (params.configId === 'reasoning_effort' && params.type === 'id') {
          currentEffort = params.value;
        }
        return { configOptions: buildOptions() };
      })
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'm-1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    // 1. Options probe forwards _meta.lody.modelCapabilities and backfills modes + modelReasoningEfforts.
    await withTestClient(
      codexV2Agent,
      {
        sessionId: 'lody-codex-v2-probe' as SessionId,
        agentConfig: { cliType: 'builtin', agentType: 'codex' },
        probeOptionsOnly: true,
      },
      async ({ client, clientStream }) => {
        const probeRes = await client.startSession(clientStream, '/workspace');
        const normalized = normalizeAcpSessionCapabilities(probeRes, {
          agent: { cliType: 'builtin', agentType: 'codex' },
        });
        expect(normalized.modes).toEqual([
          { id: 'agent', name: 'Agent', description: undefined },
          { id: 'agent-full-access', name: 'Agent (full access)', description: undefined },
        ]);
        expect(normalized.modelCapabilities).toEqual({
          'gpt-6.2-sol': { effortValues: ['medium'], fastMode: false },
          'gpt-6.2-astra': { effortValues: ['medium', 'xhigh'], fastMode: true },
        });
        expect(normalized.modelReasoningEfforts).toEqual({
          'gpt-6.2-sol': ['medium'],
          'gpt-6.2-astra': ['medium', 'xhigh'],
        });
      }
    );

    // 2. Resume sends _meta.lody.sessionConfig even with session.options advertised,
    // orders mode/model before reasoning_effort, and splits legacy model[effort] ids.
    await withTestClient(
      codexV2Agent,
      {
        sessionId: 'lody-codex-v2-resume' as SessionId,
        agentConfig: { cliType: 'builtin', agentType: 'codex' },
        modelId: 'gpt-6.2-astra[xhigh]',
        configOptionValues: {
          'fast-mode': true,
          mode: 'agent-full-access',
        },
      },
      async ({ client, clientStream }) => {
        await client.startSession(clientStream, '/workspace', 'codex-thread-1' as ACPSessionId);
        expect(seenResumes).toHaveLength(1);
        const req = seenResumes[0]!;
        expect(req._meta).toMatchObject({
          lody: {
            sessionConfig: {
              version: 1,
              modelId: 'gpt-6.2-astra[xhigh]',
            },
          },
          'ai.lody/session_config': {
            version: 1,
            modelId: 'gpt-6.2-astra[xhigh]',
          },
        });
        expect(req.configOptions?.map((opt) => opt.configId)).toEqual([
          'mode',
          'model',
          'fast-mode',
          'reasoning_effort',
        ]);
        expect(req.configOptions).toContainEqual({
          configId: 'model',
          type: 'id',
          value: 'gpt-6.2-astra',
        });
        expect(req.configOptions).toContainEqual({
          configId: 'reasoning_effort',
          type: 'id',
          value: 'xhigh',
        });

        await client.unstable_setSessionModel(
          'codex-thread-1' as ACPSessionId,
          'gpt-6.2-sol[medium]'
        );
        expect(seenSetConfigs).toEqual([
          { sessionId: 'codex-thread-1', configId: 'model', type: 'id', value: 'gpt-6.2-sol' },
          {
            sessionId: 'codex-thread-1',
            configId: 'reasoning_effort',
            type: 'id',
            value: 'medium',
          },
        ]);
      }
    );
  });

  it('preserves V2 request_permission locations, description, and tool name without fabricating file text from a patch', () => {
    const legacy = toLegacyRequestPermission('req-perm-1', {
      sessionId: 'v2-sess',
      title: 'Edit file',
      description: 'Apply schema migration outside workspace root',
      subject: {
        type: 'tool_call',
        toolCall: {
          toolCallId: 'tc-edit-1',
          name: 'Edit',
          kind: 'edit',
          status: 'pending',
          locations: [{ path: '/repo/src/app.ts', line: 42 }],
          content: [
            {
              type: 'diff',
              changes: [{ operation: 'modify', path: '/repo/src/app.ts' }],
              patch: { text: '@@ -1 +1 @@\n-old\n+new\n' },
            },
          ],
          rawInput: { file_path: '/repo/src/app.ts' },
        },
      },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    expect(legacy.toolCall).toMatchObject({
      toolCallId: 'tc-edit-1',
      title: 'Edit file',
      kind: 'edit',
      locations: [{ path: '/repo/src/app.ts', line: 42 }],
      _meta: {
        'ai.lody/tool_name': 'Edit',
        lody: { toolName: 'Edit' },
      },
    });
    // The patch has no full before/after text, so it cannot become a legacy
    // diff block; the permission card keeps locations and reason instead.
    expect(legacy.toolCall).not.toHaveProperty('content');
    expect(legacy._meta).toEqual({
      permission: { description: 'Apply schema migration outside workspace root' },
    });
  });

  it('suppresses duplicate message_snapshot transitions when message_upserted repeats streamed delta text', () => {
    const store = createAcpEntityStore();
    const wireId = asAgentWireSessionId('v2-sess-dedup');
    setRootWireSession(store, wireId);
    const scope = resolveEntitySessionScope(store, wireId);

    const first = applyDomainEventToEntityStore(store, {
      kind: 'message_chunk',
      scope,
      role: 'assistant',
      phase: 'message',
      messageId: 'msg-1',
      block: { type: 'text', text: 'Hello ' },
    });
    const second = applyDomainEventToEntityStore(store, {
      kind: 'message_chunk',
      scope,
      role: 'assistant',
      phase: 'message',
      messageId: 'msg-1',
      block: { type: 'text', text: 'world' },
    });
    const duplicateUpsert = applyDomainEventToEntityStore(store, {
      kind: 'message_upserted',
      scope,
      messageId: 'msg-1',
      role: 'assistant',
      phase: 'message',
      content: [{ type: 'text', text: 'Hello world' }],
    });

    const notifications = projectEntityTransitionsToLegacyNotifications(
      [first, second, duplicateUpsert],
      'v2-sess-dedup'
    );
    const history = applyNotificationOnHistory([], notifications);
    expect(duplicateUpsert).toEqual({ kind: 'none' });
    expect(history).toMatchObject([
      {
        role: 'assistant',
        items: [{ type: 'text', text: 'Hello world' }],
      },
    ]);
  });

  it('treats an idle background subagent that only retains a background terminal as background native work, while keeping running nested subagents as running', async () => {
    const v2Agent = v2
      .agent({ name: 'v2-subagent-bg', version: '1.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'v2-subagent-bg', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({
        sessionId: 'v2-root',
      }))
      .onRequest(v2.methods.agent.session.prompt, async () => ({ messageId: 'u-1' }))
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const nativeWorkLog: NativeAgentWork[] = [];
    const waiters: Array<{
      expected: NativeAgentWork;
      deferred: ReturnType<typeof createDeferred<void>>;
    }> = [];
    const waitForWork = (expected: NativeAgentWork) => {
      const deferred = createDeferred<void>();
      waiters.push({ expected, deferred });
      return deferred.promise;
    };

    await withTestClient(
      v2Agent,
      {
        sessionId: 'lody-v2-subagent-bg' as SessionId,
        onNativeWorkChanged: (work) => {
          nativeWorkLog.push(work);
          const next = waiters[0];
          if (next && next.expected === work) {
            waiters.shift();
            next.deferred.resolve();
          }
        },
      },
      async ({ client, clientStream, agentConn }) => {
        await client.startSession(clientStream, '/workspace');

        const childRunning = waitForWork('running');
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-root',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-1',
            title: 'Worker',
            state: { state: 'running', background: [] },
          },
        });
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-root',
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            background: [{ type: 'subagent', sessionId: 'child-1' }],
          },
        });
        await childRunning;
        expect(client.getNativeWork()).toBe('running');

        const childIdleWithTerminal = waitForWork('background');
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'child-1',
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
            background: [{ type: 'terminal', terminalId: 'dev-server-1' }],
          },
        });
        await childIdleWithTerminal;
        expect(client.getNativeWork()).toBe('background');

        const grandchildRunning = waitForWork('running');
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'child-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'grandchild-1',
            title: 'Nested Worker',
            state: { state: 'running', background: [] },
          },
        });
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'child-1',
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            background: [{ type: 'subagent', sessionId: 'grandchild-1' }],
          },
        });
        await grandchildRunning;
        expect(client.getNativeWork()).toBe('running');

        const grandchildIdleWithTerminal = waitForWork('background');
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'child-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'grandchild-1',
            state: {
              state: 'idle',
              stopReason: 'end_turn',
              background: [{ type: 'terminal', terminalId: 'dev-server-2' }],
            },
          },
        });
        await grandchildIdleWithTerminal;
        expect(client.getNativeWork()).toBe('background');

        const cleared = waitForWork(null);
        await agentConn.client.notify(v2.methods.client.session.update, {
          sessionId: 'v2-root',
          update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
        });
        await cleared;
        expect(nativeWorkLog).toEqual(['running', 'background', 'running', 'background', null]);
      }
    );
  });

  it('E2E: persists accurate per-turn diffs from ACP v2 git_patch (Codex, Claude Write, subagent) over duplex streams into LoroDoc + CodeCollabV2DiffStore with zero history leakage', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lody-v2-git-patch-e2e-'));
    const workspaceRoot = path.join(tmpDir, 'workspace');
    const dbPath = path.join(tmpDir, 'diff-store.sqlite3');
    const diffStore = new CodeCollabV2DiffStore('ws-v2-git-patch-e2e', { dbPath });
    try {
      await mkdir(workspaceRoot, { recursive: true });
      const notesFile = path.join(workspaceRoot, 'notes.md');
      const createdFile = path.join(workspaceRoot, 'created.ts');
      const deletedFile = path.join(workspaceRoot, 'obsolete.ts');
      const oldRenamedFile = path.join(workspaceRoot, 'old-name.ts');
      const newRenamedFile = path.join(workspaceRoot, 'new-name.ts');
      const claudeFile = path.join(workspaceRoot, 'claude-write.ts');
      const subFile = path.join(workspaceRoot, 'sub.ts');

      const finalNotesText = [
        '# Title',
        'line 2 updated',
        'line 3',
        'line 4',
        'line 5',
        'line 6',
        'line 7 updated',
        'line 8',
        '',
      ].join('\n');
      await writeFile(notesFile, finalNotesText, 'utf8');
      await writeFile(createdFile, 'export const created = true;\n', 'utf8');
      await writeFile(newRenamedFile, 'export const renamed = 1;\n', 'utf8');
      await writeFile(claudeFile, 'export const claude = 2;\n', 'utf8');
      await writeFile(subFile, 'export const fromSub = 2;\n', 'utf8');

      const multiHunkPatch = [
        `diff --git ${notesFile} ${notesFile}`,
        `--- ${notesFile}`,
        `+++ ${notesFile}`,
        '@@ -1,3 +1,3 @@',
        ' # Title',
        '-line 2 original',
        '+line 2 updated',
        ' line 3',
        '@@ -6,3 +6,3 @@',
        ' line 6',
        '-line 7 original',
        '+line 7 updated',
        ' line 8',
        '',
      ].join('\n');
      const addPatch = [
        `diff --git ${createdFile} ${createdFile}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ ${createdFile}`,
        '@@ -0,0 +1 @@',
        '+export const created = true;',
        '',
      ].join('\n');
      const deletePatch = [
        `diff --git ${deletedFile} ${deletedFile}`,
        'deleted file mode 100644',
        `--- ${deletedFile}`,
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-const oldOne = 1;',
        '-const oldTwo = 2;',
        '',
      ].join('\n');
      const renamePatch = [
        `diff --git ${oldRenamedFile} ${newRenamedFile}`,
        'similarity index 100%',
        `rename from ${oldRenamedFile}`,
        `rename to ${newRenamedFile}`,
        '',
      ].join('\n');
      const claudeWritePatch = [
        `diff --git ${claudeFile} ${claudeFile}`,
        `--- ${claudeFile}`,
        `+++ ${claudeFile}`,
        '@@ -1 +1 @@',
        '-export const claude = 1;',
        '+export const claude = 2;',
        '',
      ].join('\n');
      const subPatch = [
        `diff --git ${subFile} ${subFile}`,
        `--- ${subFile}`,
        `+++ ${subFile}`,
        '@@ -1 +1 @@',
        '-export const fromSub = 1;',
        '+export const fromSub = 2;',
        '',
      ].join('\n');

      const sessionDoc = new SessionDocument({} as never, 'sess-v2-e2e' as SessionId);
      const loroDoc = composeTestSessionDoc(sessionDoc);
      const backend = await createSessionBackend(sessionDoc, { historyBackend: 'loro' });

      const collectedEdits: AcpAgentEditEvidence[] = [];
      const subagentOwners: Array<string | undefined> = [];
      let historyQueue = Promise.resolve();

      const agent = v2
        .agent({ name: 'v2-diff-agent', version: '1.0.0' })
        .onRequest(v2.methods.agent.initialize, async () => ({
          protocolVersion: 2,
          info: { name: 'v2-diff-agent', version: '1.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-diff-sess' }))
        .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
          queueMicrotask(() => {
            void (async () => {
              // 1. Codex-style multi-file git_patch (in_progress -> bare completed)
              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'codex-fc-1',
                  title: 'Editing files',
                  kind: 'edit',
                  status: 'in_progress',
                  content: [
                    {
                      type: 'diff',
                      changes: [{ operation: 'modify', path: notesFile }],
                      patch: { format: 'git_patch', text: multiHunkPatch },
                    },
                    {
                      type: 'diff',
                      changes: [{ operation: 'add', path: createdFile }],
                      patch: { format: 'git_patch', text: addPatch },
                    },
                    {
                      type: 'diff',
                      changes: [{ operation: 'delete', path: deletedFile }],
                      patch: { format: 'git_patch', text: deletePatch },
                    },
                    {
                      type: 'diff',
                      changes: [
                        { operation: 'move', oldPath: oldRenamedFile, path: newRenamedFile },
                      ],
                      patch: { format: 'git_patch', text: renamePatch },
                    },
                  ],
                  locations: [
                    { path: notesFile },
                    { path: createdFile },
                    { path: deletedFile },
                    { path: oldRenamedFile },
                    { path: newRenamedFile },
                  ],
                },
              });
              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'codex-fc-1',
                  status: 'completed',
                },
              });

              // 2. Claude-style Write with string rawOutput
              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'claude-write-1',
                  title: 'Write claude-write.ts',
                  kind: 'edit',
                  status: 'pending',
                  locations: [{ path: claudeFile }],
                  rawInput: { file_path: claudeFile, content: 'export const claude = 2;\n' },
                  content: [
                    {
                      type: 'diff',
                      changes: [{ operation: 'modify', path: claudeFile }],
                      patch: { format: 'git_patch', text: claudeWritePatch },
                    },
                  ],
                },
              });
              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'claude-write-1',
                  status: 'completed',
                  rawOutput: `The file ${claudeFile} has been updated successfully.`,
                },
              });

              // 3. Subagent child session edit
              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'subagent_update',
                  sessionId: 'v2-child-1',
                  title: 'Worker',
                  state: { state: 'running' },
                },
              });
              await client.notify(v2.methods.client.session.update, {
                sessionId: 'v2-child-1',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'child-edit-1',
                  title: 'Editing files',
                  kind: 'edit',
                  status: 'in_progress',
                  content: [
                    {
                      type: 'diff',
                      changes: [{ operation: 'modify', path: subFile }],
                      patch: { format: 'git_patch', text: subPatch },
                    },
                  ],
                  locations: [{ path: subFile }],
                },
              });
              await client.notify(v2.methods.client.session.update, {
                sessionId: 'v2-child-1',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'child-edit-1',
                  status: 'completed',
                },
              });

              await client.notify(v2.methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
              });
            })();
          });
          return { messageId: 'msg-1' };
        })
        .onNotification(v2.methods.agent.session.cancel, async () => {});

      await withTestClient(
        agent,
        {
          sessionId: 'sess-v2-e2e' as SessionId,
          onUpdateMessage: (notification) => {
            historyQueue = historyQueue.then(() =>
              handleACPUpdateMessage(sessionDoc, notification, {
                targetAssistantEntryId: 'turn-1',
                backend,
                editCallback: (edits, entryId) => {
                  collectedEdits.push(...edits);
                  if (edits.some((e) => e.path === subFile)) {
                    subagentOwners.push(entryId);
                  }
                },
              })
            );
          },
        },
        async ({ client, clientStream }) => {
          const started = await client.startSession(clientStream, workspaceRoot);
          await client.prompt(started.sessionId, [{ type: 'text', text: 'apply changes' }]);
          await historyQueue;
        }
      );

      expect(subagentOwners).toEqual(['turn-1']);

      const batchResult = await pendingEventsFromAgentEditEvidenceBatch({
        workspaceRoot,
        edits: collectedEdits,
        getLatestText: (relativePath) =>
          diffStore.getLatestText({
            ownerSessionId: 'sess-v2-e2e' as SessionId,
            path: relativePath,
          }),
      });
      expect(batchResult.ok).toBe(true);
      if (!batchResult.ok) return;

      const fileDiffs = await diffStore.recordTurnDiffs({
        workspaceRoot,
        ownerSessionId: 'sess-v2-e2e' as SessionId,
        turnId: 'turn-1',
        events: mergePendingDiffStoreEvents(batchResult.events),
      });

      expect(fileDiffs).toEqual(
        expect.arrayContaining([
          { filePath: 'notes.md', add: 2, del: 2 },
          { filePath: 'created.ts', add: 1, del: 0 },
          { filePath: 'obsolete.ts', add: 0, del: 2 },
          { filePath: 'old-name.ts', add: 0, del: 1 },
          { filePath: 'new-name.ts', add: 1, del: 0 },
          { filePath: 'claude-write.ts', add: 1, del: 1 },
          { filePath: 'sub.ts', add: 1, del: 1 },
        ])
      );

      const notesSnapshot = await diffStore.getTurnDiffSnapshot({
        ownerSessionId: 'sess-v2-e2e' as SessionId,
        turnId: 'turn-1',
        path: 'notes.md',
      });
      expect(notesSnapshot).toEqual({
        status: 'ready',
        oldText: [
          '# Title',
          'line 2 original',
          'line 3',
          'line 4',
          'line 5',
          'line 6',
          'line 7 original',
          'line 8',
          '',
        ].join('\n'),
        newText: finalNotesText,
      });

      const persistedLoroJson = JSON.stringify(loroDoc.toJSON());
      expect(persistedLoroJson).not.toContain('diff --git');
      expect(persistedLoroJson).not.toContain(V2_LEGACY_DIFFS_META_KEY);
    } finally {
      await diffStore.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves structured _meta.lody.notice source and message on V2 notice updates and falls back to agentNotice', async () => {
    const warnings: Array<{ message: string; source?: string }> = [];
    const agent = v2
      .agent({ name: 'v2-notice-agent', version: '1.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'v2-notice-agent', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'v2-notice-sess' }))
      .onRequest(v2.methods.agent.session.prompt, async ({ params, client }) => {
        queueMicrotask(() => {
          void (async () => {
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'notice',
                severity: 'warning',
                title: 'Sandbox unavailable',
                description: 'Missing bwrap',
                _meta: {
                  lody: {
                    notice: {
                      level: 'warning',
                      source: 'sandboxUnavailable',
                      message: 'OS sandboxing is unavailable (missing bwrap)',
                    },
                  },
                },
              },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'notice',
                severity: 'warning',
                title: 'Heads up',
                description: 'Plain warning',
              },
            });
            await client.notify(v2.methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            });
          })();
        });
        return { messageId: 'msg-notice-1' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    await withTestClient(
      agent,
      {
        sessionId: 'sess-v2-notice' as SessionId,
        onAgentWarning: (warning) => {
          warnings.push({ message: warning.message, source: warning.source });
        },
      },
      async ({ client, clientStream }) => {
        const started = await client.startSession(clientStream, '/workspace');
        await client.prompt(started.sessionId, [{ type: 'text', text: 'check notices' }]);
      }
    );

    expect(warnings).toEqual([
      {
        source: 'sandboxUnavailable',
        message: 'OS sandboxing is unavailable (missing bwrap)',
      },
      {
        source: 'agentNotice',
        message: 'Heads up: Plain warning',
      },
    ]);
  });

  it('filters stdio MCP servers strictly to NUL-free absolute wire paths in encodeMcpServersForV2', () => {
    const capabilities = mapV2NegotiatedCapabilities({
      initResponse: {
        protocolVersion: 2,
        info: { name: 'codex-v2', version: '2.0.0' },
        capabilities: { session: { mcp: { stdio: {}, http: {} } } },
      },
      lodyCapabilities: {},
    });

    const encoded = encodeMcpServersForV2(
      [
        { type: 'stdio', name: 'posix', command: '/usr/local/bin/nmem', args: [], env: [] },
        { type: 'stdio', name: 'win', command: 'C:\\Tools\\nmem.exe', args: [], env: [] },
        { type: 'stdio', name: 'unc', command: '\\\\files\\tools\\nmem.exe', args: [], env: [] },
        { type: 'stdio', name: 'bare', command: 'nmem', args: [], env: [] },
        { type: 'stdio', name: 'drive-rel', command: '\\bin\\nmem.exe', args: [], env: [] },
        { type: 'stdio', name: 'nul', command: '/usr/bin/nmem\0', args: [], env: [] },
      ],
      capabilities
    );

    expect(encoded.map((server) => server.name)).toEqual(['posix', 'win', 'unc']);
  });
});
