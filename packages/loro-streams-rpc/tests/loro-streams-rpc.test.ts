import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentConfigId,
  CodeCollabV2RpcContentEnvelope,
  LocalProjectId,
  MachineId,
  RpcSecretEnvelopeV2,
  SessionId,
  WorkspaceId,
} from '@lody/shared';

const configId = 'config-1' as AgentConfigId;

type MockStreamsClientOptions = {
  url: URL | string;
  auth?: () => Promise<string>;
  fetch?: typeof fetch;
  webSocket?: unknown;
  timeout?: unknown;
};

type MockStreamsClientInstance = {
  options: MockStreamsClientOptions;
  create: ReturnType<typeof vi.fn>;
  head: ReturnType<typeof vi.fn>;
  append: ReturnType<typeof vi.fn>;
  readOnce: ReturnType<typeof vi.fn>;
  live: ReturnType<typeof vi.fn>;
};

const streamsClientMockFns = {
  create: vi.fn(),
  head: vi.fn(),
  append: vi.fn(),
  readOnce: vi.fn(),
  live: vi.fn(),
};

const streamsClientInstances: MockStreamsClientInstance[] = [];
let useRealStreamsClient = false;

vi.mock('@loro-dev/streams-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@loro-dev/streams-client')>();
  class MockStreamsClient {
    readonly options: MockStreamsClientOptions;
    readonly create = vi.fn((...args: unknown[]) => streamsClientMockFns.create(...args));
    readonly head = vi.fn((...args: unknown[]) => streamsClientMockFns.head(...args));
    readonly append = vi.fn((...args: unknown[]) => streamsClientMockFns.append(...args));
    readonly readOnce = vi.fn((...args: unknown[]) => streamsClientMockFns.readOnce(...args));
    readonly live = vi.fn((...args: unknown[]) => streamsClientMockFns.live(...args));

    constructor(options: MockStreamsClientOptions) {
      this.options = options;
      streamsClientInstances.push(this as unknown as MockStreamsClientInstance);
    }
  }

  return {
    ...actual,
    StreamsClient: new Proxy(actual.StreamsClient, {
      construct(_target, args) {
        if (useRealStreamsClient) {
          return new actual.StreamsClient(
            ...(args as [ConstructorParameters<typeof actual.StreamsClient>[0]])
          );
        }
        return new MockStreamsClient(...(args as [MockStreamsClientOptions]));
      },
    }),
  };
});

import {
  DS_WS_SUBPROTOCOL_V1_1,
  acquireDurableWsMultiplexer,
  decodeClientFrame,
  deriveWsAuthPoolKey,
  encodeServerFrame,
  type DsWebSocketFactory,
  type DsWebSocketLike,
  type WsAppendFrame,
} from '@loro-dev/streams-client';
import {
  LORO_STREAMS_RPC_RETENTION_SECONDS,
  LoroStreamsGatewayError,
  LoroStreamsLiveModePolicy,
  LoroStreamsMachineRpcClient,
  LoroStreamsRpcResponseDispatcher,
  HISTORY_INPUT_RESPONSE_RECOVERY_MS,
  LoroStreamsRpcRequestSchema,
  LoroMachineAcpCapabilitiesRefreshRpcRequestSchema,
  createRpcSecretRecipient,
  createLoroStreamsJsonStreamClient,
  decryptCodeCollabV2RpcPayload,
  encryptCodeCollabV2RpcPayload,
  getMachineAcpAuthenticationInputSecretContext,
  getLoroWorkspaceRpcResponseStreamId,
  getMachineAcpAuthorizationCodeSecretContext,
  normalizeLoroGatewayBaseUrl,
  type LoroJsonLiveBatchHandler,
  type LoroJsonStreamBatch,
  type LoroStreamsJsonStreamClient,
} from '../src/index';

describe('session steer RPC schema', () => {
  it('parses the steer handoff payload', () => {
    const result = LoroStreamsRpcRequestSchema.safeParse({
      jsonrpc: '2.0',
      id: 'request-1',
      method: 'session/steer',
      rpcVersion: '1',
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      replyTo: 'workspace-1:rpc:res',
      sentAt: 1,
      expiresAt: 2,
      params: {
        sessionId: 'session-1',
        expectedTurnId: 'assistant:user-1',
        userTurnId: 'user-2',
        userId: 'user-1',
        timestamp: '2026-07-11T00:00:00.000Z',
        inputConfig: { prompt: 'change direction' },
      },
    });

    expect(result.success).toBe(true);
  });
});

const codexProvider = { cliType: 'builtin', agentType: 'codex' } as const;

const getLastStreamsClientInstance = (): MockStreamsClientInstance => {
  const instance = streamsClientInstances.at(-1);
  if (!instance) {
    throw new Error('Expected a StreamsClient instance');
  }
  return instance;
};

const createMockStreamPart = (value: unknown) => ({
  json: <T = unknown>() => value as T,
});

beforeEach(() => {
  streamsClientInstances.length = 0;
  streamsClientMockFns.create.mockReset();
  streamsClientMockFns.head.mockReset();
  streamsClientMockFns.append.mockReset();
  streamsClientMockFns.readOnce.mockReset();
  streamsClientMockFns.live.mockReset();
});

const createFakeStreamClient = () => {
  const ensured: string[] = [];
  const appended: Array<{ streamId: string; value: unknown }> = [];
  const queuedBatches: LoroJsonStreamBatch[] = [];
  const waiters: Array<(batch: LoroJsonStreamBatch) => void> = [];
  const appendCountWaiters: Array<{ count: number; resolve: () => void }> = [];

  const streamClient: LoroStreamsJsonStreamClient = {
    ensureJsonStream: vi.fn(async (streamId: string) => {
      ensured.push(streamId);
    }),
    appendJson: vi.fn(async (streamId: string, value: unknown) => {
      appended.push({ streamId, value });
      for (let index = appendCountWaiters.length - 1; index >= 0; index -= 1) {
        const waiter = appendCountWaiters[index];
        if (waiter && appended.length >= waiter.count) {
          appendCountWaiters.splice(index, 1);
          waiter.resolve();
        }
      }
      return 'next-offset';
    }),
    readJsonLive: vi.fn(
      async (
        _streamId: string,
        _state,
        onBatch: LoroJsonLiveBatchHandler,
        options?: { signal?: AbortSignal }
      ) => {
        while (!options?.signal?.aborted) {
          const batch =
            queuedBatches.shift() ??
            (await new Promise<LoroJsonStreamBatch>((resolve, reject) => {
              const onAbort = () => {
                reject(new Error('aborted'));
              };
              options?.signal?.addEventListener('abort', onAbort, { once: true });
              waiters.push((next) => {
                options?.signal?.removeEventListener('abort', onAbort);
                resolve(next);
              });
            }));
          await onBatch(batch);
        }
      }
    ),
  };

  return {
    ensured,
    appended,
    streamClient,
    async waitForAppendedCount(count: number): Promise<void> {
      if (appended.length >= count) return;
      await new Promise<void>((resolve) => appendCountWaiters.push({ count, resolve }));
    },
    pushBatch(batch: LoroJsonStreamBatch) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(batch);
        return;
      }
      queuedBatches.push(batch);
    },
  };
};

describe('LoroStreamsMachineRpcClient', () => {
  describe('capability refresh force field', () => {
    // How a daemon without the acpCapabilityRefreshCache capability parses this
    // request: the same strict schema minus the params field that build never
    // declared. Derived from the current schema so it cannot drift from what shipped.
    const previousGenerationSchema = LoroMachineAcpCapabilitiesRefreshRpcRequestSchema.extend({
      params: LoroMachineAcpCapabilitiesRefreshRpcRequestSchema.shape.params.omit({ force: true }),
    });

    const emitRefreshRequest = async (force: boolean | undefined): Promise<unknown> => {
      const fake = createFakeStreamClient();
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });
      void client
        .requestMachineAcpCapabilitiesRefresh({ configId, force, timeoutMs: 5_000 })
        .catch(() => undefined);
      await vi.waitFor(() => expect(fake.appended).toHaveLength(1));
      return fake.appended[0]?.value;
    };

    it('omits the field entirely when the caller did not negotiate a forced refresh', async () => {
      const request = await emitRefreshRequest(undefined);

      // A strict schema rejects the key even when its value is undefined, so
      // absence — not falsiness — is what keeps an older daemon able to answer.
      expect(Object.keys((request as { params: object }).params)).not.toContain('force');
      expect(previousGenerationSchema.safeParse(request).success).toBe(true);
      expect(LoroStreamsRpcRequestSchema.safeParse(request).success).toBe(true);
    });

    it('sends the field when the caller negotiated a forced refresh', async () => {
      const request = await emitRefreshRequest(true);

      expect((request as { params: { force?: boolean } }).params.force).toBe(true);
      expect(LoroStreamsRpcRequestSchema.safeParse(request).success).toBe(true);
      // The regression negotiation prevents: an older daemon fails to parse the
      // request and drops it without a reply, so the caller only sees a timeout.
      expect(previousGenerationSchema.safeParse(request).success).toBe(false);
    });
  });

  it('sends session terminate requests and resolves the response', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestSessionTerminate({
      sessionId: 'session-1',
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));

    const request = fake.appended[0]?.value as { id: string; replyTo: string };
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        method: 'session/terminate',
        params: { sessionId: 'session-1' },
      })
    );

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'session/terminate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'session/terminate_response',
            sessionId: 'session-1',
            success: true,
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      type: 'session/terminate_response',
      sessionId: 'session-1',
      success: true,
    });
    client.stop();
  });

  it('sends side-panel placement in session fork requests', async () => {
    const fake = createFakeStreamClient();
    const sourceSessionId = 'source-session' as SessionId;
    const targetSessionId = 'side-session' as SessionId;
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestSessionFork({
      sourceSessionId,
      sourceTurnId: 'assistant-turn',
      targetSessionId,
      requestedByUserId: 'user-1',
      targetPlacement: 'side-panel',
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));

    const request = fake.appended[0]?.value as { id: string };
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        method: 'session/fork',
        params: {
          sourceSessionId: 'source-session',
          sourceTurnId: 'assistant-turn',
          targetSessionId: 'side-session',
          requestedByUserId: 'user-1',
          targetPlacement: 'side-panel',
        },
      })
    );

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'session/fork',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'session/fork_response',
            sourceSessionId: 'source-session',
            targetSessionId: 'side-session',
            success: true,
            partial: false,
            warnings: [],
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      type: 'session/fork_response',
      sourceSessionId: 'source-session',
      targetSessionId: 'side-session',
      success: true,
      partial: false,
      warnings: [],
    });
    client.stop();
  });

  it('round-trips session edit-and-resend requests', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const responsePromise = client.requestSessionEditAndResend({
      sessionId: 'session-1' as SessionId,
      expectedUserTurnId: 'user-old',
      replacementUserTurnId: 'user-new',
      requestedByUserId: 'user-1',
      timestamp: '2026-08-03T00:00:00.000Z',
      inputConfig: { prompt: 'replacement', cliType: 'builtin', agentType: 'codex' },
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));

    const request = fake.appended[0]?.value as { id: string };
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        method: 'session/edit-and-resend',
        params: expect.objectContaining({
          sessionId: 'session-1',
          expectedUserTurnId: 'user-old',
          replacementUserTurnId: 'user-new',
        }),
      })
    );

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'session/edit-and-resend',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'session/edit-and-resend_response',
            sessionId: 'session-1',
            replacementUserTurnId: 'user-new',
            success: true,
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toMatchObject({
      success: true,
      replacementUserTurnId: 'user-new',
    });
    client.stop();
  });

  it('forwards includeDisk on machine status only when asked', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    void client.requestMachineStatus({ timeoutMs: 5000, includeDisk: true });
    void client.requestMachineStatus({ timeoutMs: 5000 });
    await vi.waitFor(() => expect(fake.appended).toHaveLength(2));
    // Older daemons reject unknown params, so the default request stays empty.
    expect(fake.appended.map((entry) => (entry.value as { params: unknown }).params)).toEqual([
      { includeDisk: true },
      {},
    ]);
    client.stop();
  });

  it('sends machine status requests and resolves matching RPC responses', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachineStatus({ timeoutMs: 5000 });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string; replyTo: string; method: string };
    expect(request.method).toBe('machine/status');
    expect(fake.appended[0]?.streamId).toBe('workspace-1:rpc:req:machine-1');
    expect(fake.ensured).toEqual([request.replyTo]);

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-1',
            success: true,
            resources: {
              totalMemoryGB: 16,
              usedMemoryGB: 8,
              freeMemoryGB: 8,
              totalCpus: 8,
              cpuUsagePercent: 25,
            },
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({
        type: 'machine/status_response',
        success: true,
      })
    );

    client.stop();
  });

  it('requests live session status', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const livePromise = client.requestSessionLiveStatus({
      sessionId: 'session-1',
      timeoutMs: 5000,
    });
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));
    const liveRequest = fake.appended[0]?.value as { id: string; method: string; params: unknown };
    expect(liveRequest).toMatchObject({
      method: 'session/live-status',
      params: { sessionId: 'session-1' },
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: liveRequest.id,
          method: 'session/live-status',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'session/live-status_response',
            machineId: 'machine-1',
            sessionId: 'session-1',
            success: true,
            state: 'waiting',
            observedAtMs: 123,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });
    await expect(livePromise).resolves.toMatchObject({ success: true, state: 'waiting' });

    client.stop();
  });

  it('shares one workspace response stream across multiple machine clients', async () => {
    const fake = createFakeStreamClient();
    const responseDispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient: fake.streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
    });
    const machineOne = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
      responseDispatcher,
    });
    const machineTwo = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-2',
      streamClient: fake.streamClient,
      responseDispatcher,
    });

    const machineOneResponse = machineOne.requestMachineStatus({ timeoutMs: 5000 });
    const machineTwoResponse = machineTwo.requestMachineStatus({ timeoutMs: 5000 });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(2);
    });
    await vi.waitFor(() => {
      expect(fake.streamClient.readJsonLive).toHaveBeenCalledTimes(1);
    });

    const machineOneRequest = fake.appended[0]?.value as {
      id: string;
      replyTo: string;
      method: string;
    };
    const machineTwoRequest = fake.appended[1]?.value as {
      id: string;
      replyTo: string;
      method: string;
    };
    expect(fake.appended.map((entry) => entry.streamId)).toEqual([
      'workspace-1:rpc:req:machine-1',
      'workspace-1:rpc:req:machine-2',
    ]);
    expect(machineOneRequest.replyTo).toBe('workspace-1:rpc:res:client-1');
    expect(machineTwoRequest.replyTo).toBe('workspace-1:rpc:res:client-1');

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: machineTwoRequest.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-2',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-2',
            success: true,
            resources: {
              totalMemoryGB: 32,
              usedMemoryGB: 12,
              freeMemoryGB: 20,
              totalCpus: 12,
              cpuUsagePercent: 30,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: machineOneRequest.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-1',
            success: true,
            resources: {
              totalMemoryGB: 16,
              usedMemoryGB: 8,
              freeMemoryGB: 8,
              totalCpus: 8,
              cpuUsagePercent: 25,
            },
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await expect(machineOneResponse).resolves.toEqual(
      expect.objectContaining({ machineId: 'machine-1', success: true })
    );
    await expect(machineTwoResponse).resolves.toEqual(
      expect.objectContaining({ machineId: 'machine-2', success: true })
    );

    machineOne.stop();
    machineTwo.stop();
    expect(fake.streamClient.readJsonLive).toHaveBeenCalledTimes(1);
    responseDispatcher.stop();
  });

  it('builds workspace-level response stream bases without machine ids', () => {
    expect(getLoroWorkspaceRpcResponseStreamId('workspace-1')).toBe('workspace-1:rpc:res');
  });

  it('cancels only the stopped client pending requests when sharing a response dispatcher', async () => {
    const fake = createFakeStreamClient();
    const responseDispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient: fake.streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
    });
    const machineOne = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
      responseDispatcher,
    });
    const machineTwo = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-2',
      streamClient: fake.streamClient,
      responseDispatcher,
    });

    const machineOneResponse = machineOne.requestMachineStatus({ timeoutMs: 5000 });
    const machineTwoResponse = machineTwo.requestMachineStatus({ timeoutMs: 5000 });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(2);
    });

    const machineOneRequest = fake.appended[0]?.value as { id: string };
    const machineTwoRequest = fake.appended[1]?.value as { id: string };
    machineOne.stop();
    await expect(machineOneResponse).resolves.toBeNull();

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: machineOneRequest.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-1',
            success: true,
            resources: {
              totalMemoryGB: 16,
              usedMemoryGB: 8,
              freeMemoryGB: 8,
              totalCpus: 8,
              cpuUsagePercent: 25,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: machineTwoRequest.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-2',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-2',
            success: true,
            resources: {
              totalMemoryGB: 32,
              usedMemoryGB: 12,
              freeMemoryGB: 20,
              totalCpus: 12,
              cpuUsagePercent: 30,
            },
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await expect(machineTwoResponse).resolves.toEqual(
      expect.objectContaining({ machineId: 'machine-2', success: true })
    );

    machineTwo.stop();
    responseDispatcher.stop();
  });

  it('wraps remote Code Collab request and response payloads in the owner session envelope', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestCodeCollabOpenText({
      sessionId: 'session-child',
      ownerSessionId: 'session-parent',
      path: 'src/app.ts',
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as {
      id: string;
      replyTo: string;
      method: string;
      params: unknown;
    };
    expect(request.method).toBe('code-collab/open-text');
    expect(request.params).toEqual(
      expect.objectContaining({
        type: 'code-collab-v2-content-envelope',
        ownerSessionId: 'session-parent',
      })
    );
    await expect(
      decryptCodeCollabV2RpcPayload(
        request.params as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toEqual({
      sessionId: 'session-child',
      path: 'src/app.ts',
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'code-collab/open-text',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: await encryptCodeCollabV2RpcPayload('session-parent', {
            status: 'ok',
            path: 'src/app.ts',
            digest: `sha256:${'0'.repeat(64)}`,
            text: {
              encoding: 'plain',
              text: 'hi',
              rawBytes: 2,
            },
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      status: 'ok',
      path: 'src/app.ts',
      digest: `sha256:${'0'.repeat(64)}`,
      text: {
        encoding: 'plain',
        text: 'hi',
        rawBytes: 2,
      },
    });

    client.stop();
  });

  it('decrypts remote Code Collab error payload data from the owner session envelope', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestCodeCollabOpenText({
      sessionId: 'session-child',
      ownerSessionId: 'session-parent',
      path: 'src/app.ts',
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string };
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'code-collab/open-text',
          rpcVersion: '1',
          machineId: 'machine-1',
          error: {
            code: 'permission_denied',
            message: 'Denied',
            data: await encryptCodeCollabV2RpcPayload('session-parent', {
              status: 'error',
              code: 'permission_denied',
              message: 'Denied',
            }),
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      status: 'error',
      code: 'permission_denied',
      message: 'Denied',
    });

    client.stop();
  });

  it('sends machine ping requests and resolves pong responses', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachinePing({
      requestId: 'ping-1',
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string; method: string; params: unknown };
    expect(request.method).toBe('machine/ping');
    expect(request.params).toEqual({ requestId: 'ping-1' });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/ping',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/ping_response',
            machineId: 'machine-1',
            requestId: 'ping-1',
            success: true,
            message: 'pong',
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      type: 'machine/ping_response',
      machineId: 'machine-1',
      requestId: 'ping-1',
      success: true,
      message: 'pong',
    });

    client.stop();
  });

  describe('a gateway 503 while appending a request', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const failAppendsWith503 = (fake: ReturnType<typeof createFakeStreamClient>, count: number) => {
      const append = fake.streamClient.appendJson;
      let failures = 0;
      fake.streamClient.appendJson = vi.fn(async (streamId: string, value: unknown) => {
        if (failures < count) {
          failures += 1;
          throw new LoroStreamsGatewayError('append to stream failed', 503, 'cluster_not_ready');
        }
        return await append(streamId, value);
      });
    };

    it('retries a machine status read so it still reaches the machine', async () => {
      vi.useFakeTimers();
      const fake = createFakeStreamClient();
      failAppendsWith503(fake, 2);
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });

      const responsePromise = client.requestMachineStatus({ timeoutMs: 5000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.appended).toHaveLength(1);
      const request = fake.appended[0]?.value as { id: string };
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: request.id,
            method: 'machine/status',
            rpcVersion: '1',
            machineId: 'machine-1',
            result: { type: 'machine/status_response', machineId: 'machine-1', success: true },
          },
        ],
        nextOffset: '1',
        cursor: 'cursor-1',
        upToDate: true,
      });

      await expect(responsePromise).resolves.toMatchObject({ success: true });
      client.stop();
    });

    it('gives up on a status read once the outage outlasts the retries', async () => {
      vi.useFakeTimers();
      const fake = createFakeStreamClient();
      failAppendsWith503(fake, Number.POSITIVE_INFINITY);
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });

      const responsePromise = client.requestMachineStatus({ timeoutMs: 5000 });
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(responsePromise).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('append to stream failed'),
      });
      expect(fake.streamClient.appendJson).toHaveBeenCalledTimes(4);
      client.stop();
    });

    it('never repeats an upgrade request, which may already have been delivered', async () => {
      vi.useFakeTimers();
      const fake = createFakeStreamClient();
      failAppendsWith503(fake, 1);
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });

      const responsePromise = client.requestMachineUpgrade({
        requesterUserId: 'user-1',
        requestToken: 'signed-token',
        requestId: 'upgrade-1',
        targetVersion: 'latest',
        timeoutMs: 5000,
      });
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(responsePromise).resolves.toMatchObject({ success: false });
      expect(fake.appended).toHaveLength(0);
      client.stop();
    });
  });

  it('sends machine upgrade requests and resolves ack responses', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachineUpgrade({
      requesterUserId: 'user-1',
      requestToken: 'signed-token',
      requestId: 'upgrade-1',
      targetVersion: 'latest',
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string; method: string; params: unknown };
    expect(request.method).toBe('machine/upgrade');
    expect(request.params).toEqual({
      requesterUserId: 'user-1',
      requestToken: 'signed-token',
      requestId: 'upgrade-1',
      targetVersion: 'latest',
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/upgrade',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/upgrade_response',
            machineId: 'machine-1',
            requestId: 'upgrade-1',
            success: true,
            accepted: true,
            disposition: 'accepted',
            currentVersion: '0.66.1',
            targetVersion: 'latest',
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual({
      type: 'machine/upgrade_response',
      machineId: 'machine-1',
      requestId: 'upgrade-1',
      success: true,
      accepted: true,
      disposition: 'accepted',
      currentVersion: '0.66.1',
      targetVersion: 'latest',
    });

    client.stop();
  });

  it('rounds calibrated timestamps before appending RPC requests', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
      now: () => 1234.56,
    });

    const responsePromise = client.requestMachineStatus({ timeoutMs: 1000 });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { sentAt: number; expiresAt: number };
    expect(request.sentAt).toBe(1235);
    expect(request.expiresAt).toBe(2235);
    expect(Number.isInteger(request.sentAt)).toBe(true);
    expect(Number.isInteger(request.expiresAt)).toBe(true);

    client.stop();
    await expect(responsePromise).resolves.toBeNull();
  });

  it('accepts fractional timestamps from already appended RPC requests', () => {
    const parsed = LoroStreamsRpcRequestSchema.safeParse({
      jsonrpc: '2.0',
      id: 'request-1',
      method: 'local-project/git-state',
      rpcVersion: '1',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      replyTo: 'workspace-1:rpc:res:machine-1:client-1',
      sentAt: 1234.56,
      expiresAt: 2234.56,
      params: {
        localProjectId: 'local-project-1',
        requestedByUserId: 'user-1',
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('pre-ensures fresh random UUID response stream without pre-ensuring request stream', async () => {
    const events: string[] = [];
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async (streamId: string) => {
        events.push(`ensure:${streamId}`);
      }),
      appendJson: vi.fn(async (streamId: string) => {
        events.push(`append:${streamId}`);
        return 'next-offset';
      }),
      readJsonLive: vi.fn(
        async (_streamId, _state, _onBatch, options?: { signal?: AbortSignal }) => {
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
      ),
    };
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient,
    });

    const responsePromise = client.requestMachineStatus({ timeoutMs: 1 });

    await vi.waitFor(() => {
      expect(streamClient.appendJson).toHaveBeenCalled();
    });

    expect(events).toEqual([
      expect.stringMatching(/^ensure:workspace-1:rpc:res:machine-1:/),
      'append:workspace-1:rpc:req:machine-1',
    ]);
    expect(streamClient.appendJson).toHaveBeenCalledWith(
      'workspace-1:rpc:req:machine-1',
      expect.objectContaining({
        method: 'machine/status',
        replyTo: expect.stringMatching(/^workspace-1:rpc:res:machine-1:/),
      })
    );

    client.stop();
    await expect(responsePromise).resolves.toBeNull();
  });

  it('preserves refresh request context when RPC returns an error envelope', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
      configId,
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as {
      id: string;
      params?: {
        configId?: string;
      };
    };
    expect(request.params?.configId).toBe(configId);
    expect(request.params).toEqual({ configId });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          error: {
            code: 'rpc_version_mismatch',
            message: 'Expected rpcVersion=1, got 0',
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({
        type: 'machine/acp-capabilities-refresh_response',
        configId,
        cliType: 'builtin',
        agentType: 'unknown',
        success: false,
      })
    );

    client.stop();
  });

  it.each([true, false])(
    'negotiates runtime status without changing legacy binary reads (updates %s)',
    async (updates) => {
      const fake = createFakeStreamClient();
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });
      try {
        const params = {
          agentType: 'claude',
          ...(updates && { includeRuntimeUpdate: true as const }),
        };
        const response = client.requestMachineAcpBinaryStatus(params);
        await fake.waitForAppendedCount(1);
        const request = fake.appended[0]?.value as { id: string; params: unknown };
        expect(request.params).toStrictEqual(params);
        const result = {
          type: 'machine/acp-binary-status_response',
          machineId: 'machine-1',
          agentType: 'claude',
          success: true,
          status: 'installed',
          version: '1.2.0',
          ...(updates && {
            runtimeUpdate: { targetVersion: '1.3.0', phase: 'verifying', percent: 100 },
          }),
        };
        fake.pushBatch({
          messages: [
            {
              jsonrpc: '2.0',
              id: request.id,
              method: 'machine/acp-binary-status',
              rpcVersion: '1',
              machineId: 'machine-1',
              result,
            },
          ],
          nextOffset: '2',
          cursor: 'cursor-2',
          upToDate: true,
        });
        await expect(response).resolves.toEqual(result);
      } finally {
        client.stop();
      }
    }
  );

  it('emits ACP binary progress without resolving the refresh request early', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const onProgress = vi.fn();

    const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
      configId,
      onProgress,
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string };
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-binary-progress',
            machineId: 'machine-1',
            agentType: 'codex',
            status: 'downloading',
            downloadedBytes: 10,
            totalBytes: 100,
            percent: 10,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: false,
    });

    await vi.waitFor(() => {
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'machine/acp-binary-progress',
          status: 'downloading',
          percent: 10,
        })
      );
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-capabilities-refresh_response',
            machineId: 'machine-1',
            configId,
            cliType: 'builtin',
            agentType: 'codex',
            success: true,
            modes: [],
            models: [],
            availableCommands: [],
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({
        type: 'machine/acp-capabilities-refresh_response',
        success: true,
      })
    );

    client.stop();
  });

  it('cancels the exact capability refresh pending and ignores its late progress', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const controller = new AbortController();
    const onProgress = vi.fn();

    const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
      configId,
      onProgress,
      signal: controller.signal,
      timeoutMs: 5000,
    });
    await fake.waitForAppendedCount(1);

    const request = fake.appended[0]?.value as { id: string };
    controller.abort();

    await expect(responsePromise).resolves.toBeNull();
    await fake.waitForAppendedCount(2);
    expect(fake.appended[1]?.value).toEqual(
      expect.objectContaining({
        method: 'machine/acp-capabilities-refresh-cancel',
        params: { requestId: request.id },
      })
    );

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-binary-progress',
            machineId: 'machine-1',
            agentType: 'codex',
            status: 'downloading',
            percent: 25,
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });
    await Promise.resolve();
    expect(onProgress).not.toHaveBeenCalled();

    client.stop();
  });

  it('cancels the exact capability refresh after its response timeout', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeStreamClient();
      let markOriginalAppendStarted!: () => void;
      const originalAppendStarted = new Promise<void>((resolve) => {
        markOriginalAppendStarted = resolve;
      });
      let releaseOriginalAppend!: () => void;
      const originalAppendCanFinish = new Promise<void>((resolve) => {
        releaseOriginalAppend = resolve;
      });
      let markCancellationAppended!: () => void;
      const cancellationAppended = new Promise<void>((resolve) => {
        markCancellationAppended = resolve;
      });
      fake.streamClient.appendJson = vi.fn(async (streamId: string, value: unknown) => {
        fake.appended.push({ streamId, value });
        const method = (value as { method?: string }).method;
        if (method === 'machine/acp-capabilities-refresh') {
          markOriginalAppendStarted();
          await originalAppendCanFinish;
        } else if (method === 'machine/acp-capabilities-refresh-cancel') {
          markCancellationAppended();
        }
        return 'next-offset';
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId: 'machine-1',
        streamClient: fake.streamClient,
      });

      const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
        configId,
        timeoutMs: 1_000,
      });
      await originalAppendStarted;

      const request = fake.appended[0]?.value as { id: string };
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(responsePromise).resolves.toBeNull();
      expect(fake.appended).toHaveLength(1);

      releaseOriginalAppend();
      await cancellationAppended;
      expect(fake.appended[1]?.value).toEqual(
        expect.objectContaining({
          method: 'machine/acp-capabilities-refresh-cancel',
          params: { requestId: request.id },
        })
      );

      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the exact capability refresh when its owning client stops', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
      configId,
      timeoutMs: 5_000,
    });
    await fake.waitForAppendedCount(1);
    const request = fake.appended[0]?.value as { id: string };

    client.stop();

    await expect(responsePromise).resolves.toBeNull();
    await fake.waitForAppendedCount(2);
    expect(fake.appended[1]?.value).toEqual(
      expect.objectContaining({
        method: 'machine/acp-capabilities-refresh-cancel',
        params: { requestId: request.id },
      })
    );
  });

  it('does not append a capability refresh when its owning client stops immediately', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestMachineAcpCapabilitiesRefresh({
      configId,
      timeoutMs: 5_000,
    });
    client.stop();

    await expect(responsePromise).resolves.toBeNull();
    expect(fake.appended).toEqual([]);
  });

  it('streams structured ACP authorization before resolving the final response', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const onProgress = vi.fn();

    const responsePromise = client.requestMachineAcpAuthenticate({
      requestId: 'auth-1',
      action: 'start',
      configId,
      onProgress,
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as { id: string; params?: unknown };
    expect(request.params).toEqual(
      expect.objectContaining({
        requestId: 'auth-1',
        action: 'start',
        configId,
      })
    );
    expect(request.params).toEqual({
      requestId: 'auth-1',
      action: 'start',
      configId,
      rpcSecretVersion: 2,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authentication-progress',
            machineId: 'machine-1',
            requestId: 'auth-1',
            agentType: 'kimi',
            status: 'authorization',
            authorizationUrl: 'https://www.kimi.com/code/authorize_device?user_code=GI5T-ACD0',
            userCode: 'GI5T-ACD0',
            expiresInSeconds: 1800,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: false,
    });

    await vi.waitFor(() => {
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'authorization',
          authorizationUrl: 'https://www.kimi.com/code/authorize_device?user_code=GI5T-ACD0',
          userCode: 'GI5T-ACD0',
        })
      );
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authenticate_response',
            machineId: 'machine-1',
            requestId: 'auth-1',
            agentType: 'kimi',
            success: true,
            disposition: 'authenticated',
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({ disposition: 'authenticated', success: true })
    );

    client.stop();
  });

  it('persists only ciphertext when submitting a browser authorization code', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const recipient = await createRpcSecretRecipient();
    let resolveProgressReceived: () => void = () => {};
    const progressReceived = new Promise<void>((resolve) => {
      resolveProgressReceived = resolve;
    });
    const startPromise = client.requestMachineAcpAuthenticate({
      requestId: 'auth-claude',
      action: 'start',
      configId,
      timeoutMs: 5000,
      onProgress: () => resolveProgressReceived(),
    });
    await fake.waitForAppendedCount(1);
    const startRequest = fake.appended[0]?.value as { id: string };
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: startRequest.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authentication-progress',
            machineId: 'machine-1',
            requestId: 'auth-claude',
            agentType: 'claude',
            status: 'authorization',
            authorizationUrl: 'https://claude.ai/oauth/authorize',
            acceptsAuthorizationCode: true,
            authorizationCodePublicKey: recipient.publicKey,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: false,
    });
    await progressReceived;

    const responsePromise = client.requestMachineAcpAuthenticate({
      requestId: 'auth-code-ack',
      action: 'submit-code',
      authenticationRequestId: 'auth-claude',
      authorizationCode: 'browser-returned-code',
      timeoutMs: 5000,
    });

    await fake.waitForAppendedCount(2);

    const request = fake.appended[1]?.value as {
      id: string;
      params?: { authorizationCodeEnvelope?: RpcSecretEnvelopeV2 };
    };
    expect(JSON.stringify(request)).not.toContain('browser-returned-code');
    expect(request.params).toEqual(
      expect.objectContaining({
        requestId: 'auth-code-ack',
        action: 'submit-code',
        authenticationRequestId: 'auth-claude',
        authorizationCodeEnvelope: expect.objectContaining({
          type: 'rpc-secret-envelope-v2',
          algorithm: 'XWING-HPKE-CHACHA20POLY1305',
        }),
      })
    );
    await expect(
      recipient.decrypt(
        request.params!.authorizationCodeEnvelope!,
        getMachineAcpAuthorizationCodeSecretContext({
          workspaceId: 'workspace-1',
          machineId: 'machine-1',
          authenticationRequestId: 'auth-claude',
        })
      )
    ).resolves.toBe('browser-returned-code');

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authenticate_response',
            machineId: 'machine-1',
            requestId: 'auth-code-ack',
            agentType: 'claude',
            success: true,
            disposition: 'input-accepted',
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({ disposition: 'input-accepted', success: true })
    );

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: startRequest.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authenticate_response',
            machineId: 'machine-1',
            requestId: 'auth-claude',
            agentType: 'claude',
            success: true,
            disposition: 'authenticated',
          },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });
    await expect(startPromise).resolves.toEqual(
      expect.objectContaining({ disposition: 'authenticated', success: true })
    );

    client.stop();
  });

  it('binds encrypted form input to the authentication request and interaction', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    const recipient = await createRpcSecretRecipient();
    let resolveProgressReceived: () => void = () => {};
    const progressReceived = new Promise<void>((resolve) => {
      resolveProgressReceived = resolve;
    });
    const startPromise = client.requestMachineAcpAuthenticate({
      requestId: 'auth-custom',
      action: 'start',
      configId,
      timeoutMs: 5000,
      onProgress: () => resolveProgressReceived(),
    });
    await fake.waitForAppendedCount(1);
    const startRequest = fake.appended[0]?.value as { id: string };
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: startRequest.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authentication-progress',
            machineId: 'machine-1',
            requestId: 'auth-custom',
            agentType: 'custom-agent',
            status: 'input-required',
            interactionId: 'form-1',
            message: 'Complete sign-in',
            form: {
              fields: [{ id: 'code', type: 'secret', label: 'Code', required: true }],
            },
            authenticationInputPublicKey: recipient.publicKey,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: false,
    });
    await progressReceived;

    const authenticationInput = JSON.stringify({
      action: 'accept',
      content: { code: 'secret-code' },
    });
    const responsePromise = client.requestMachineAcpAuthenticate({
      requestId: 'auth-input-ack',
      action: 'submit-input',
      authenticationRequestId: 'auth-custom',
      interactionId: 'form-1',
      authenticationInput,
      timeoutMs: 5000,
    });
    await fake.waitForAppendedCount(2);
    const inputRequest = fake.appended[1]?.value as {
      id: string;
      params?: { authenticationInputEnvelope?: RpcSecretEnvelopeV2 };
    };
    expect(JSON.stringify(inputRequest)).not.toContain('secret-code');
    await expect(
      recipient.decrypt(
        inputRequest.params!.authenticationInputEnvelope!,
        getMachineAcpAuthenticationInputSecretContext({
          workspaceId: 'workspace-1',
          machineId: 'machine-1',
          authenticationRequestId: 'auth-custom',
          interactionId: 'form-1',
        })
      )
    ).resolves.toBe(authenticationInput);

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: inputRequest.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authenticate_response',
            machineId: 'machine-1',
            requestId: 'auth-input-ack',
            agentType: 'custom-agent',
            success: true,
            disposition: 'input-accepted',
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });
    await expect(responsePromise).resolves.toMatchObject({ disposition: 'input-accepted' });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: startRequest.id,
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/acp-authenticate_response',
            machineId: 'machine-1',
            requestId: 'auth-custom',
            agentType: 'custom-agent',
            success: true,
            disposition: 'authenticated',
          },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });
    await expect(startPromise).resolves.toMatchObject({ disposition: 'authenticated' });
    client.stop();
  });

  it('sends local project control requests and resolves matching RPC responses', async () => {
    const fake = createFakeStreamClient();
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const localProjectId = 'local-project-1' as LocalProjectId;
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestLocalProjectControl({
      request: {
        type: 'local-project/sync-history',
        machineId,
        workspaceId,
        localProjectId,
        provider: codexProvider,
      },
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as {
      id: string;
      replyTo: string;
      method: string;
      params?: { request?: { type?: string } };
    };
    expect(request.method).toBe('local-project/control');
    expect(request.params?.request?.type).toBe('local-project/sync-history');

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'local-project/control',
          rpcVersion: '1',
          machineId,
          result: {
            ok: true,
            type: 'local-project/sync-history',
            result: {
              listed: 0,
              lastListedAt: 1,
              sessions: [],
            },
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({
        ok: true,
        type: 'local-project/sync-history',
      })
    );

    client.stop();
  });

  it('keeps preview creation pending beyond public route propagation and resolves its response', async () => {
    const proof = {
      runtimeNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      requestToken: 'synthetic-preview-proof',
    };
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    vi.useFakeTimers();
    try {
      const responsePromise = client.requestSessionPreviewCreate({
        proof,
        sessionId: 'session-1',
        requestedByUserId: 'user-1',
        target: { protocol: 'http', host: '127.0.0.1', port: 5173 },
        approval: {
          source: 'browser_address',
          targetClass: 'loopback',
          target: { protocol: 'http', host: '127.0.0.1', port: 5173 },
          confirmedByUserId: 'user-1',
          confirmedAt: 1000,
        },
      });

      await fake.waitForAppendedCount(1);
      let settled = false;
      void responsePromise.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(65_000);
      expect(settled).toBe(false);

      const request = fake.appended[0]?.value as {
        id: string;
        method: string;
        params?: { sessionId?: string; requestedByUserId?: string };
      };
      expect(request.method).toBe('session/preview-create');
      expect(request.params).toEqual({
        proof,
        sessionId: 'session-1',
        requestedByUserId: 'user-1',
        target: { protocol: 'http', host: '127.0.0.1', port: 5173 },
        approval: {
          source: 'browser_address',
          targetClass: 'loopback',
          target: { protocol: 'http', host: '127.0.0.1', port: 5173 },
          confirmedByUserId: 'user-1',
          confirmedAt: 1000,
        },
        restart: undefined,
      });

      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: request.id,
            method: 'session/preview-create',
            rpcVersion: '1',
            machineId: 'machine-1',
            result: {
              type: 'session/preview-create_response',
              sessionId: 'session-1',
              success: false,
              error: 'tunnel_not_configured',
              message: 'Remote preview is not configured.',
            },
          },
        ],
        nextOffset: '3',
        cursor: 'cursor-3',
        upToDate: true,
      });

      await expect(responsePromise).resolves.toEqual(
        expect.objectContaining({
          type: 'session/preview-create_response',
          sessionId: 'session-1',
          success: false,
          error: 'tunnel_not_configured',
        })
      );
    } finally {
      client.stop();
      vi.useRealTimers();
    }
  });

  it('roundtrips a project member probe with its typed result', async () => {
    vi.useFakeTimers();
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });
    try {
      const pending = client.requestProjectProbeLocalMember({
        localProjectId: 'local-1' as LocalProjectId,
        requestedByUserId: 'user-1',
      });
      await fake.waitForAppendedCount(1);
      const request = fake.appended[0]!.value as { id: string; method: string; params: unknown };
      expect(request).toMatchObject({
        method: 'project/probe-local-member',
        params: { localProjectId: 'local-1', requestedByUserId: 'user-1' },
      });
      const result = {
        type: 'project/probe-local-member',
        repoFullName: 'acme/api',
        isGit: true,
        submodules: [{ path: 'proto', url: '../proto.git', repoFullName: 'acme/proto' }],
      };
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: request.id,
            method: request.method,
            rpcVersion: '1',
            machineId: 'machine-1',
            result,
          },
        ],
        nextOffset: '1',
        cursor: '1',
        upToDate: true,
      });
      expect(await pending).toEqual(result);
    } finally {
      client.stop();
      vi.useRealTimers();
    }
  });

  it('sends local project git state requests and resolves git state responses', async () => {
    const fake = createFakeStreamClient();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient: fake.streamClient,
    });

    const responsePromise = client.requestLocalProjectGitState({
      localProjectId: 'local-project-1' as LocalProjectId,
      requestedByUserId: 'user-1',
      timeoutMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const request = fake.appended[0]?.value as {
      id: string;
      method: string;
      params?: { localProjectId?: string; requestedByUserId?: string };
    };
    expect(request.method).toBe('local-project/git-state');
    expect(request.params).toEqual({
      localProjectId: 'local-project-1',
      requestedByUserId: 'user-1',
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: request.id,
          method: 'local-project/git-state',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'local-project/git-state_response',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            localProjectId: 'local-project-1',
            success: true,
            observedAtMs: 123.5,
            state: {
              git: true,
              currentBranch: 'feature/a',
              defaultBranch: 'main',
              branches: ['main', 'feature/a'],
              githubRepoFullName: 'owner/repo',
              workingTree: {
                clean: true,
                staged: false,
                unstaged: false,
                untracked: false,
                conflicted: false,
              },
            },
          },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });

    await expect(responsePromise).resolves.toEqual(
      expect.objectContaining({
        type: 'local-project/git-state_response',
        success: true,
        observedAtMs: 123.5,
        state: expect.objectContaining({ git: true, currentBranch: 'feature/a' }),
      })
    );

    const listPromise = client.requestLocalProjectBranches({
      localProjectId: 'local-project-1' as LocalProjectId,
      requestedByUserId: 'user-1',
      query: 'feature',
      limit: 20,
      cursor: '20',
      timeoutMs: 5000,
    });
    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(2);
    });
    const listRequest = fake.appended[1]?.value as {
      id: string;
      method: string;
      params?: Record<string, unknown>;
    };
    expect(listRequest.method).toBe('local-project/list-branches');
    expect(listRequest.params).toEqual({
      localProjectId: 'local-project-1',
      requestedByUserId: 'user-1',
      query: 'feature',
      limit: 20,
      cursor: '20',
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: listRequest.id,
          method: 'local-project/list-branches',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'local-project/list-branches_response',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            localProjectId: 'local-project-1',
            success: true,
            observedAtMs: 456,
            result: {
              git: true,
              currentBranch: 'feature/a',
              defaultBranch: 'main',
              pinnedBranches: ['main', 'feature/a'],
              branches: ['feature/a', 'feature/b'],
              truncated: true,
              nextCursor: '40',
              totalCount: 65,
            },
          },
        },
      ],
      nextOffset: '5',
      cursor: 'cursor-5',
      upToDate: true,
    });
    await expect(listPromise).resolves.toEqual(
      expect.objectContaining({
        type: 'local-project/list-branches_response',
        success: true,
        result: expect.objectContaining({
          git: true,
          branches: ['feature/a', 'feature/b'],
          nextCursor: '40',
        }),
      })
    );

    client.stop();
  });

  it('replays the first response even when it lands before the live reader starts', async () => {
    let queuedResponse: Record<string, unknown> | null = null;
    let firstPollState: string | undefined;
    let resolveAppend: (() => void) | null = null;
    const appendDone = new Promise<void>((resolve) => {
      resolveAppend = resolve;
    });

    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async (_streamId: string, value: unknown) => {
        const request = value as { id: string };
        queuedResponse = {
          jsonrpc: '2.0',
          id: request.id,
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          result: {
            type: 'machine/status_response',
            machineId: 'machine-1',
            success: true,
            resources: {
              totalMemoryGB: 16,
              usedMemoryGB: 8,
              freeMemoryGB: 8,
              totalCpus: 8,
              cpuUsagePercent: 25,
            },
          },
        };
        resolveAppend?.();
        return '1';
      }),
      readJsonLive: vi.fn(async (_streamId: string, state, onBatch, options) => {
        firstPollState ??= state.nextOffset;
        await appendDone;
        await onBatch({
          messages: queuedResponse && state.nextOffset === '-1' ? [queuedResponse] : [],
          nextOffset: '1',
          cursor: 'cursor-1',
          upToDate: true,
        });
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'));
          options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }),
    };

    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient,
    });

    await expect(client.requestMachineStatus({ timeoutMs: 5000 })).resolves.toEqual(
      expect.objectContaining({
        type: 'machine/status_response',
        success: true,
      })
    );
    expect(firstPollState).toBe('-1');

    client.stop();
  });
});

describe('createLoroStreamsJsonStreamClient', () => {
  it('defaults to the proxy gateway', () => {
    expect(() => normalizeLoroGatewayBaseUrl(undefined)).toThrow(/must be provided/);
  });

  it('creates JSON streams through StreamsClient and forwards TTL', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: true,
      result: {
        created: true,
        contentType: 'application/json',
        nextOffset: '-1',
        closed: false,
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com/',
    });

    await client.ensureJsonStream('workspace-1:rpc:req:machine-1', 61.8);

    const instance = getLastStreamsClientInstance();
    expect(String(instance.options.url)).toBe(
      'https://streams.example.com/ds/bucket-1/workspace-1%3Arpc%3Areq%3Amachine-1'
    );
    expect(await instance.options.auth?.()).toBe('token-1');
    expect(streamsClientMockFns.create).toHaveBeenCalledWith({
      contentType: 'application/json',
      ttlSeconds: 61,
    });
  });

  it('adds request context to stream ensure errors', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: false,
      result: {
        code: 'timeout',
        phase: 'connect',
        timeoutMs: 30_000,
        message: 'TIMEOUT: connect request exceeded 30000ms',
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
      timeout: { connectTimeoutMs: 30_000 },
    });

    await expect(client.ensureJsonStream('workspace-1:rpc:req:machine-1')).rejects.toThrow(
      'Failed to ensure stream workspace-1:rpc:req:machine-1 (operation=json.ensure, method=PUT, url=https://streams.example.com/ds/bucket-1/workspace-1%3Arpc%3Areq%3Amachine-1, code=timeout, phase=connect, timeoutMs=30000): TIMEOUT: connect request exceeded 30000ms'
    );
  });

  it('reuses legacy JSON streams without TTL when ensure hits a 409 conflict', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: false,
      result: {
        code: 'conflict',
        status: 409,
        message:
          "create failed with status 409: stream already exists with stream-ttl 'None' (request '3600')",
      },
    });
    streamsClientMockFns.head.mockResolvedValue({
      ok: true,
      result: {
        contentType: 'application/json',
        nextOffset: '17',
        closed: false,
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });

    await expect(client.ensureJsonStream('workspace-1:rpc:req:machine-1', 3600)).resolves.toBe(
      undefined
    );
    expect(streamsClientMockFns.head).toHaveBeenCalledWith();
  });

  it('keeps rejecting 409 conflicts when the existing JSON stream has a different TTL', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: false,
      result: {
        code: 'conflict',
        status: 409,
        message: "create failed with status 409: stream already exists with stream-ttl '120'",
      },
    });
    streamsClientMockFns.head.mockResolvedValue({
      ok: true,
      result: {
        contentType: 'application/json',
        nextOffset: '17',
        closed: false,
        ttlSeconds: 120,
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });

    await expect(client.ensureJsonStream('workspace-1:rpc:req:machine-1', 3600)).rejects.toThrow(
      LoroStreamsGatewayError
    );
    expect(streamsClientMockFns.head).toHaveBeenCalledWith();
  });

  it('serializes JSON payloads before appending', async () => {
    streamsClientMockFns.append.mockResolvedValue({
      ok: true,
      result: {
        status: 204,
        nextOffset: '42',
        closed: false,
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });

    await expect(client.appendJson('workspace-1:rpc:req:machine-1', { id: 'msg-1' })).resolves.toBe(
      '42'
    );
    expect(streamsClientMockFns.append).toHaveBeenCalledWith({
      part: {
        contentType: 'application/json',
        body: JSON.stringify({ id: 'msg-1' }),
      },
    });
  });

  it('routes JSON RPC ensure requests through other shard origins', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: true,
      result: {
        status: 201,
        nextOffset: '0',
        closed: false,
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.invalid',
      shardUrls: {
        other: ['https://api-a.streams.invalid', 'https://api-b.streams.invalid'],
      },
    });

    await client.ensureJsonStream('workspace-1:rpc:req:machine-1');
    const instance = getLastStreamsClientInstance();
    expect(new URL(String(instance.options.url)).hostname).toMatch(/^api-[ab]\.streams\.invalid$/);
  });

  it('caches ensured JSON streams across calls and re-ensures after append returns 404', async () => {
    streamsClientMockFns.create.mockResolvedValue({
      ok: true,
      result: {
        created: true,
        contentType: 'application/json',
        nextOffset: '-1',
        closed: false,
      },
    });
    streamsClientMockFns.append.mockResolvedValueOnce({
      ok: false,
      result: {
        code: 'not_found',
        status: 404,
        message: 'stream expired',
      },
    });

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });

    await client.ensureJsonStream('workspace-1:rpc:req:machine-1', 3600);
    await client.ensureJsonStream('workspace-1:rpc:req:machine-1', 3600);
    expect(streamsClientMockFns.create).toHaveBeenCalledTimes(1);

    await expect(
      client.appendJson('workspace-1:rpc:req:machine-1', { id: 'msg-1' })
    ).rejects.toThrow(LoroStreamsGatewayError);

    await client.ensureJsonStream('workspace-1:rpc:req:machine-1', 3600);
    expect(streamsClientMockFns.create).toHaveBeenCalledTimes(2);
  });

  it('routes hot JSON RPC appends and live reads through shard origins', async () => {
    streamsClientMockFns.append.mockResolvedValue({
      ok: true,
      result: {
        status: 204,
        nextOffset: '42',
        closed: false,
      },
    });
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'up_to_date',
          mode: 'sse',
          nextOffset: '42',
          cursor: 'cursor-2',
        };
      })()
    );

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.invalid',
      shardUrls: {
        catchup: ['https://control-a.streams.invalid', 'https://control-b.streams.invalid'],
        largePost: [
          'https://write-a.streams.invalid',
          'https://write-b.streams.invalid',
          'https://write-c.streams.invalid',
        ],
      },
    });

    await client.appendJson('workspace-1:rpc:req:machine-1', { id: 'msg-1' });
    const appendInstance = getLastStreamsClientInstance();
    expect(new URL(String(appendInstance.options.url)).hostname).toMatch(
      /^write-[abc]\.streams\.invalid$/
    );

    await client.readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {});
    const liveInstance = getLastStreamsClientInstance();
    expect(new URL(String(liveInstance.options.url)).hostname).toMatch(
      /^control-[ab]\.streams\.invalid$/
    );
  });

  it('opens SSE live reads from the requested offset and cursor', async () => {
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'data',
          mode: 'sse',
          nextOffset: '42',
          cursor: 'cursor-2',
          payload: createMockStreamPart([{ id: 'msg-1' }]),
        };
        yield {
          type: 'eof',
          mode: 'sse',
          nextOffset: '42',
        };
      })()
    );
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const batches: LoroJsonStreamBatch[] = [];

    await client.readJsonLive(
      'workspace-1:rpc:req:machine-1',
      {
        nextOffset: '41',
        cursor: 'cursor-1',
      },
      (batch) => {
        batches.push(batch);
      }
    );

    expect(streamsClientMockFns.live).toHaveBeenCalledWith({
      offset: '41',
      mode: 'sse',
      // readJsonLive wraps the caller signal in an idle watchdog, so the live
      // read always receives a (non-undefined) AbortSignal.
      signal: expect.any(AbortSignal),
    });
    expect(batches).toEqual([
      {
        messages: [{ id: 'msg-1' }],
        nextOffset: '42',
        cursor: 'cursor-2',
        upToDate: false,
      },
      {
        messages: [],
        nextOffset: '42',
        cursor: undefined,
        upToDate: true,
      },
    ]);
  });

  it('can read JSON live streams through long-poll for RPC response streams', async () => {
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'up_to_date',
          mode: 'long-poll',
          nextOffset: '42',
          cursor: 'cursor-2',
        };
      })()
    );
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
      liveMode: 'long-poll',
    });
    const batches: LoroJsonStreamBatch[] = [];

    await client.readJsonLive(
      'workspace-1:rpc:res:client-1',
      {
        nextOffset: '41',
        cursor: 'cursor-1',
      },
      (batch) => {
        batches.push(batch);
      }
    );

    expect(streamsClientMockFns.live).toHaveBeenCalledWith({
      offset: '41',
      mode: 'long-poll',
      // readJsonLive wraps the caller signal in an idle watchdog, so the live
      // read always receives a (non-undefined) AbortSignal.
      signal: expect.any(AbortSignal),
    });
    expect(batches).toEqual([
      {
        messages: [],
        nextOffset: '42',
        cursor: 'cursor-2',
        upToDate: true,
      },
    ]);
  });

  it('delivers live data events before up_to_date', async () => {
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'data',
          mode: 'sse',
          nextOffset: '42',
          cursor: 'cursor-2',
          payload: createMockStreamPart([{ id: 'msg-1' }]),
        };
        yield {
          type: 'data',
          mode: 'sse',
          nextOffset: '42',
          cursor: 'cursor-2',
          payload: createMockStreamPart({ id: 'msg-2' }),
        };
        yield {
          type: 'up_to_date',
          mode: 'sse',
          nextOffset: '42',
          cursor: 'cursor-2',
        };
      })()
    );

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const batches: LoroJsonStreamBatch[] = [];

    await client.readJsonLive(
      'workspace-1:rpc:req:machine-1',
      {
        nextOffset: '41',
        cursor: 'cursor-1',
      },
      (batch) => {
        batches.push(batch);
      }
    );

    expect(streamsClientMockFns.live).toHaveBeenCalledWith({
      offset: '41',
      mode: 'sse',
      // readJsonLive wraps the caller signal in an idle watchdog, so the live
      // read always receives a (non-undefined) AbortSignal.
      signal: expect.any(AbortSignal),
    });
    expect(batches).toEqual([
      {
        messages: [{ id: 'msg-1' }],
        nextOffset: '42',
        cursor: 'cursor-2',
        upToDate: false,
      },
      {
        messages: [{ id: 'msg-2' }],
        nextOffset: '42',
        cursor: 'cursor-2',
        upToDate: false,
      },
      {
        messages: [],
        nextOffset: '42',
        cursor: 'cursor-2',
        upToDate: true,
      },
    ]);
  });

  it('maps status errors from StreamsClient back to LoroStreamsGatewayError', async () => {
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'error',
          mode: 'sse',
          error: {
            code: 'not_found',
            status: 404,
            message: 'live read failed with status 404',
          },
        };
      })()
    );

    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });

    await expect(
      client.readJsonLive('workspace-1:rpc:req:missing-machine', { nextOffset: '41' }, () => {})
    ).rejects.toBeInstanceOf(LoroStreamsGatewayError);
  });

  it('routes repeated appends for one stream to a single stable shard host', async () => {
    streamsClientMockFns.append.mockResolvedValue({
      ok: true,
      result: { status: 204, nextOffset: '1', closed: false },
    });
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.invalid',
      shardUrls: {
        largePost: [
          'https://write-a.streams.invalid',
          'https://write-b.streams.invalid',
          'https://write-c.streams.invalid',
          'https://write-d.streams.invalid',
        ],
      },
    });

    const hosts = new Set<string>();
    for (let index = 0; index < 5; index += 1) {
      await client.appendJson('workspace-1:rpc:req:machine-1', { id: `msg-${index}` });
      hosts.add(new URL(String(getLastStreamsClientInstance().options.url)).hostname);
    }

    // Stable (not random) shard selection: every append for the same request
    // stream must target the same host so the browser reuses the warm connection
    // and keeps its CORS preflight cached. Random selection would have spread
    // these across the four write shards.
    expect(hosts.size).toBe(1);
    expect([...hosts][0]).toMatch(/^write-[abcd]\.streams\.invalid$/);
  });

  describe('readJsonLive idle watchdog', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // Flush the microtask queue without advancing the (faked) clock, so a
    // mock live generator can make progress between timer advances.
    const flushMicrotasks = async (): Promise<void> => {
      for (let index = 0; index < 8; index += 1) {
        await Promise.resolve();
      }
    };

    // A live generator that emits `events` then holds the connection open until
    // aborted, then ends cleanly — mirroring the streams client returning "done"
    // on an AbortError.
    const liveEmittingThenIdle = (events: ReadonlyArray<Record<string, unknown>>) =>
      vi.fn((input: { signal?: AbortSignal }) =>
        (async function* () {
          for (const event of events) {
            yield event;
          }
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) {
              resolve();
              return;
            }
            input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        })()
      );

    const lastLiveSignal = (): AbortSignal => {
      const [firstCall] = streamsClientMockFns.live.mock.calls;
      if (!firstCall) {
        throw new Error('expected streams client live() to have been called');
      }
      return (firstCall[0] as { signal: AbortSignal }).signal;
    };

    it('aborts and returns cleanly when a live read is idle past the timeout', async () => {
      streamsClientMockFns.live.mockImplementation(liveEmittingThenIdle([]));
      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        liveIdleTimeoutMs: 1000,
      });

      let settled = false;
      const read = client
        .readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {})
        .then(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);

      // Crossing the idle timeout aborts the read; it resolves (never throws) so
      // the caller's read loop reconnects from the saved offset.
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(settled).toBe(true);
      expect(lastLiveSignal().aborted).toBe(true);
    });

    it('resets the idle timer on each event so an active stream is not aborted', async () => {
      let releaseSecondEvent: () => void = () => {};
      const secondEvent = new Promise<void>((resolve) => {
        releaseSecondEvent = resolve;
      });
      streamsClientMockFns.live.mockImplementation((input: { signal?: AbortSignal }) =>
        (async function* () {
          yield { type: 'up_to_date', mode: 'sse', nextOffset: '1', cursor: 'c1' };
          await secondEvent;
          yield { type: 'up_to_date', mode: 'sse', nextOffset: '2', cursor: 'c2' };
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        })()
      );
      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        liveIdleTimeoutMs: 1000,
      });

      const batches: LoroJsonStreamBatch[] = [];
      let settled = false;
      const read = client
        .readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, (batch) => {
          batches.push(batch);
        })
        .then(() => {
          settled = true;
        });

      // First event (t~=0) armed the timer to fire at t=1000. Advance close to it.
      await flushMicrotasks();
      expect(batches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(900);
      expect(settled).toBe(false);

      // Deliver the second event at t=900: it must reset the timer to fire at
      // t=1900, not the original t=1000.
      releaseSecondEvent();
      await flushMicrotasks();
      expect(batches).toHaveLength(2);

      // t=1800: past the original deadline but before the reset one — still alive.
      await vi.advanceTimersByTimeAsync(900);
      expect(settled).toBe(false);

      // t=1900: 1000ms of silence after the last event — now it aborts.
      await vi.advanceTimersByTimeAsync(100);
      await read;
      expect(settled).toBe(true);
    });

    it('does not arm the idle watchdog when liveIdleTimeoutMs is 0', async () => {
      streamsClientMockFns.live.mockImplementation(liveEmittingThenIdle([]));
      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        liveIdleTimeoutMs: 0,
      });

      const parent = new AbortController();
      let settled = false;
      const read = client
        .readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {}, {
          signal: parent.signal,
        })
        .then(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(settled).toBe(false);

      // The caller's stop signal still tears the read down even with no watchdog.
      parent.abort();
      await flushMicrotasks();
      await read;
      expect(settled).toBe(true);
    });

    it('aborts the live read when the caller stop signal aborts', async () => {
      streamsClientMockFns.live.mockImplementation(liveEmittingThenIdle([]));
      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        liveIdleTimeoutMs: 60_000,
      });

      const parent = new AbortController();
      let settled = false;
      const read = client
        .readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {}, {
          signal: parent.signal,
        })
        .then(() => {
          settled = true;
        });

      await flushMicrotasks();
      expect(settled).toBe(false);

      parent.abort();
      await flushMicrotasks();
      await read;
      expect(settled).toBe(true);
      expect(lastLiveSignal().aborted).toBe(true);
    });

    it('keeps the idle watchdog disarmed during quiet WebSocket live reads', async () => {
      streamsClientMockFns.live.mockImplementation((input: { signal?: AbortSignal }) =>
        (async function* () {
          yield { type: 'up_to_date', mode: 'ws', nextOffset: '10', cursor: undefined };
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        })()
      );
      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        liveIdleTimeoutMs: 500,
        webSocket: {
          enabled: true,
          url: 'https://streams.example.com',
          authPoolKey: 'ws-pool-1',
        },
      });

      const parent = new AbortController();
      let settled = false;
      const read = client
        .readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {}, {
          signal: parent.signal,
        })
        .then(() => {
          settled = true;
        });

      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe(false);
      expect(lastLiveSignal().aborted).toBe(false);

      parent.abort();
      await flushMicrotasks();
      await read;
      expect(settled).toBe(true);
    });
  });

  it('passes webSocket, mode auto, and autoCreate when WebSocket is enabled', async () => {
    const webSocket = {
      enabled: true as const,
      url: 'https://streams.example.com',
      authPoolKey: 'workspace-1',
    };
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield {
          type: 'up_to_date',
          mode: 'ws',
          nextOffset: '11',
          cursor: undefined,
        };
        yield {
          type: 'data',
          mode: 'ws',
          nextOffset: '12',
          cursor: undefined,
          payload: createMockStreamPart({ id: 'ws-msg-1' }),
        };
      })()
    );
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
      webSocket,
    });
    const batches: LoroJsonStreamBatch[] = [];

    await client.readJsonLive(
      'workspace-1:rpc:res:client-1',
      { nextOffset: '-1' },
      (batch) => {
        batches.push(batch);
      },
      { autoCreate: { contentType: 'application/json', ttlSeconds: 3600 } }
    );

    expect(client.webSocketEnabled).toBe(true);
    expect(getLastStreamsClientInstance().options.webSocket).toEqual(webSocket);
    expect(streamsClientMockFns.live).toHaveBeenCalledWith({
      offset: '-1',
      mode: 'auto',
      webSocket,
      autoCreate: { contentType: 'application/json', ttlSeconds: 3600 },
      signal: expect.any(AbortSignal),
    });
    expect(batches).toEqual([
      { messages: [], nextOffset: '11', cursor: undefined, upToDate: true },
      { messages: [{ id: 'ws-msg-1' }], nextOffset: '12', cursor: undefined, upToDate: false },
    ]);
  });

  it('forwards unauthorized auth context to options.auth so HTTP 401 evicts rejected tokens', async () => {
    streamsClientMockFns.append.mockResolvedValue({
      ok: true,
      result: { nextOffset: '1' },
    });
    const calls: unknown[] = [];
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'fallback-token',
      auth: async (context) => {
        calls.push(context);
        return context?.reason === 'unauthorized' ? 'refreshed-token' : 'initial-token';
      },
      baseUrl: 'https://streams.example.com',
    });

    await client.appendJson('workspace-1:rpc:req:machine-1', { id: 'msg-1' });
    const streamsAuth = getLastStreamsClientInstance().options.auth as (context?: {
      reason: 'request' | 'unauthorized';
      status?: 401 | 403;
      previousToken?: string;
    }) => Promise<string>;
    expect(await streamsAuth({ reason: 'request' })).toBe('initial-token');
    expect(
      await streamsAuth({ reason: 'unauthorized', status: 401, previousToken: 'initial-token' })
    ).toBe('refreshed-token');
    expect(calls).toEqual([
      { reason: 'request' },
      { reason: 'unauthorized', status: 401, previousToken: 'initial-token' },
    ]);
  });

  it('keeps long-poll mode when pinned even with WebSocket enabled', async () => {
    const webSocket = {
      enabled: true as const,
      url: 'https://streams.example.com',
      authPoolKey: 'workspace-1',
    };
    streamsClientMockFns.live.mockReturnValue(
      (async function* () {
        yield { type: 'up_to_date', mode: 'long-poll', nextOffset: '1', cursor: 'c1' };
      })()
    );
    const client = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
      webSocket,
    });
    const policy = new LoroStreamsLiveModePolicy({ pin: 'long-poll' });

    await client.readJsonLive('workspace-1:rpc:res:client-1', { nextOffset: 'now' }, () => {}, {
      modePolicy: policy,
    });

    expect(streamsClientMockFns.live).toHaveBeenCalledWith({
      offset: 'now',
      mode: 'long-poll',
      webSocket,
      signal: expect.any(AbortSignal),
    });
  });

  it('uses WS APPEND on the shared ready multiplexer for small payloads and falls back to HTTP POST above 256 KiB', async () => {
    const wsAppends: WsAppendFrame[] = [];
    const httpPosts: Array<{ url: string; bodyBytes: number }> = [];
    let wsFactoryCalls = 0;

    const webSocketFactory: DsWebSocketFactory = () => {
      wsFactoryCalls += 1;
      const socket: DsWebSocketLike = {
        protocol: DS_WS_SUBPROTOCOL_V1_1,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data) {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
          const frame = decodeClientFrame(bytes, true);
          if (frame.type === 'auth') {
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'auth_ok',
                    reqId: frame.reqId,
                    expiresAtUnixSec: BigInt(Math.floor(Date.now() / 1000) + 3600),
                  },
                  true
                ),
              });
            });
          } else if (frame.type === 'join') {
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'join_ok',
                    alias: frame.alias,
                    startOffset: 0n,
                    streamClosed: false,
                    contentType: 'application/json',
                  },
                  true
                ),
              });
            });
          } else if (frame.type === 'leave') {
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'left',
                    alias: frame.alias,
                    serverInitiated: false,
                  },
                  true
                ),
              });
            });
          } else if (frame.type === 'append') {
            wsAppends.push(frame);
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'ack',
                    reqId: frame.reqId,
                    nextOffset: 42n,
                    created: false,
                    duplicate: false,
                  },
                  true
                ),
              });
            });
          }
        },
        close() {},
      };
      queueMicrotask(() => socket.onopen?.({}));
      return socket;
    };

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const bodyBytes =
          typeof init.body === 'string'
            ? new TextEncoder().encode(init.body).byteLength
            : init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)
              ? init.body.byteLength
              : 0;
        httpPosts.push({ url, bodyBytes });
      }
      return new Response(null, {
        status: 204,
        headers: { 'Stream-Next-Offset': '00000000000000000099' },
      });
    });

    const authPoolKey = 'workspace-ws-append-test';
    const wsAuth = async () => 'token-1';
    const lease = acquireDurableWsMultiplexer({
      url: 'https://streams.example.com',
      authPoolKey: deriveWsAuthPoolKey({ authPoolKey }, wsAuth),
      auth: wsAuth,
      probe: false,
      webSocketFactory,
    });

    const sub = lease.multiplexer.joinDurable('bucket-1/workspace-1:rpc:res', 'tail', {
      onData() {},
    });

    useRealStreamsClient = true;
    try {
      await vi.waitFor(() => expect(lease.multiplexer.state).toBe('ready'));

      const client = createLoroStreamsJsonStreamClient({
        bucketId: 'bucket-1',
        getToken: async () => 'token-1',
        baseUrl: 'https://streams.example.com',
        fetchImpl,
        webSocket: {
          enabled: true,
          url: 'https://streams.example.com',
          authPoolKey,
          auth: wsAuth,
          probe: false,
          webSocketFactory,
        },
      });

      const smallPayload = { jsonrpc: '2.0', id: 'req-small', method: 'machine/ping' };
      await expect(client.appendJson('workspace-1:rpc:req:machine-1', smallPayload)).resolves.toBe(
        '00000000000000000042'
      );
      expect(wsFactoryCalls).toBe(1);
      expect(httpPosts).toHaveLength(0);
      expect(wsAppends).toHaveLength(1);
      expect(wsAppends[0]?.stream).toBe('bucket-1/workspace-1:rpc:req:machine-1');
      expect(wsAppends[0]?.contentType).toBe('application/json');
      expect(JSON.parse(new TextDecoder().decode(wsAppends[0]?.payload))).toEqual(smallPayload);

      const largePayload = {
        jsonrpc: '2.0',
        id: 'req-large',
        data: 'x'.repeat(270 * 1024),
      };
      await expect(client.appendJson('workspace-1:rpc:req:machine-1', largePayload)).resolves.toBe(
        '00000000000000000099'
      );
      expect(wsAppends).toHaveLength(1);
      expect(httpPosts).toHaveLength(1);
      expect(httpPosts[0]?.url).toBe(
        'https://streams.example.com/ds/bucket-1/workspace-1%3Arpc%3Areq%3Amachine-1'
      );
      expect(httpPosts[0]?.bodyBytes).toBeGreaterThan(256 * 1024);
    } finally {
      useRealStreamsClient = false;
      await sub.leave().catch(() => {});
      lease.release();
    }
  });
});

// Regression coverage for cf80d2c12, which pinned the browser Machine RPC
// response dispatcher to long-poll after an SSE-only attempt lost responses.
// SSE-only is unsafe because the streams client's `auto` mode only downgrades on
// an explicit "SSE unsupported" 400: an SSE read that fails (or connects and
// then never delivers) after startup ends the live iterator and every pending
// call waits out its timeout. These drive the real stream client and dispatcher
// over a mocked streams transport, with no sleeps or wall-clock races.
describe('machine RPC response live transport fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    streamsClientMockFns.append.mockResolvedValue({
      ok: true,
      result: { status: 204, nextOffset: '1', closed: false },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const flushMicrotasks = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) {
      await Promise.resolve();
    }
  };

  type LiveCall = { offset: string; mode: string };

  const untilAborted = async (signal: AbortSignal | undefined): Promise<void> => {
    if (signal?.aborted !== false) {
      return;
    }
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  };

  /**
   * Mocks the streams transport so SSE always ends with a retry-exhausted error
   * while long-poll works, and records what each live read asked for.
   */
  const mockBrokenSseTransport = () => {
    const calls: LiveCall[] = [];
    let deliverOverLongPoll: ((messages: unknown[]) => void) | null = null;

    streamsClientMockFns.live.mockImplementation(
      (input: { offset: string; mode: string; signal?: AbortSignal }) => {
        calls.push({ offset: input.offset, mode: input.mode });
        if (input.mode !== 'long-poll') {
          return (async function* () {
            yield {
              type: 'error',
              mode: 'sse',
              error: { code: 'timeout', message: 'live sse read timed out' },
              attempt: 3,
              maxAttempts: 3,
              retryExhausted: true,
            };
          })();
        }
        return (async function* () {
          yield { type: 'up_to_date', mode: 'long-poll', nextOffset: '7', cursor: 'lp-cursor' };
          const messages = await new Promise<unknown[] | null>((resolve) => {
            deliverOverLongPoll = resolve;
            void untilAborted(input.signal).then(() => resolve(null));
          });
          if (messages === null) {
            return;
          }
          yield {
            type: 'data',
            mode: 'long-poll',
            nextOffset: '8',
            cursor: 'lp-cursor',
            payload: createMockStreamPart(messages),
          };
          await untilAborted(input.signal);
        })();
      }
    );

    return {
      calls,
      deliver(messages: unknown[]) {
        if (!deliverOverLongPoll) {
          throw new Error('expected a long-poll live read to be waiting');
        }
        deliverOverLongPoll(messages);
      },
    };
  };

  const machineStatusResponse = (id: string, machineId: string) => ({
    jsonrpc: '2.0',
    id,
    method: 'machine/status',
    rpcVersion: '1',
    machineId,
    result: {
      type: 'machine/status_response',
      machineId,
      success: true,
      resources: {
        totalMemoryGB: 16,
        usedMemoryGB: 8,
        freeMemoryGB: 8,
        totalCpus: 8,
        cpuUsagePercent: 25,
      },
    },
  });

  const signal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  const inputRecoveryHarness = (
    policy = new LoroStreamsLiveModePolicy(),
    holdAppend = false,
    abortThrows = false
  ) => {
    const appendEntered = signal(),
      appendReleased = signal(),
      appendFinished = signal();
    let finishedCount = 0;
    const appendWaiters: Array<{ count: number; resolve(): void }> = [];
    const requests: Array<{ id: string; method: string }> = [];
    const reads: Array<{
      mode: string;
      offset?: string;
      signal?: AbortSignal;
      reply(messages: unknown[]): Promise<void>;
    }> = [];
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: async () => {},
      appendJson: async (_id, value) => {
        const request = LoroStreamsRpcRequestSchema.parse(value);
        requests.push({ id: request.id, method: request.method });
        appendEntered.resolve();
        if (holdAppend) await appendReleased.promise;
        return 'request-offset';
      },
      readJsonLive: async (_id, state, onBatch, options) => {
        reads.push({
          mode: options?.modePolicy?.selectRequestMode() ?? 'sse',
          offset: state.nextOffset,
          signal: options?.signal,
          reply: async (messages) => {
            await onBatch({ messages, nextOffset: '43', cursor: 'cursor-43', upToDate: false });
          },
        });
        await onBatch({ messages: [], nextOffset: '42', cursor: 'cursor-42', upToDate: true });
        await untilAborted(options?.signal);
        if (abortThrows) throw new DOMException('Aborted', 'AbortError');
      },
    };
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      liveModePolicy: policy,
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient,
      responseDispatcher: dispatcher,
      trace: (event) => {
        if (event !== 'machine rpc transport append finished') return;
        appendFinished.resolve();
        finishedCount += 1;
        for (const waiter of appendWaiters) if (finishedCount >= waiter.count) waiter.resolve();
      },
    });
    const input = (timeoutMs = 30_000) =>
      client.requestSessionHistoryWrite({
        sessionId: 'session-1' as SessionId,
        operation: 'accept_input_and_dispatch',
        payload: { entry: { id: 'input-1' } },
        timeoutMs,
      });
    const receipt = async (index = 0) => ({
      jsonrpc: '2.0',
      id: requests[index]!.id,
      method: 'session/history-write',
      rpcVersion: '1',
      machineId: 'machine-1',
      result: await encryptCodeCollabV2RpcPayload('session-1', {
        type: 'session/history-write_response',
        sessionId: 'session-1',
        operation: 'accept_input_and_dispatch',
        success: true,
        result: { status: 'accepted', turnId: 'input-1', active: true },
        historyRevision: 1,
        historyCount: 1,
        historyChange: null,
      }),
    });
    const waitForAppends = (count: number) =>
      finishedCount >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => appendWaiters.push({ count, resolve }));
    return {
      dispatcher,
      client,
      requests,
      reads,
      input,
      receipt,
      appendEntered,
      appendReleased,
      appendFinished,
      waitForAppends,
    };
  };

  it.each(['sse', 'long-poll', 'abort-error', 'diagnostic-error'] as const)(
    'renews a stalled %s response read and receives the real encrypted input receipt before timeout',
    async (mode) => {
      const policy = new LoroStreamsLiveModePolicy({
        onChange:
          mode === 'diagnostic-error'
            ? () => {
                throw new Error('Diagnostic sink failed');
              }
            : undefined,
      });
      if (mode === 'long-poll')
        policy.noteReadOutcome({
          requestedMode: 'auto',
          observedTransport: 'long-poll',
          deliveredBatch: true,
        });
      const h = inputRecoveryHarness(policy, false, mode === 'abort-error');
      let settled = false;
      const pending = h.input().then((value) => {
        settled = true;
        return value;
      });
      try {
        await h.appendFinished.promise;
        await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS - 1);
        expect(settled).toBe(false);
        expect(h.reads).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.reads.map((read) => [read.mode, read.offset])).toEqual([
          [mode === 'long-poll' ? 'long-poll' : 'auto', '-1'],
          ['long-poll', '42'],
        ]);
        // Recovery alone is never delivery, even when the actual owner is slow.
        expect(settled).toBe(false);
        await h.reads[1]!.reply([await h.receipt()]);
        await expect(pending).resolves.toMatchObject({
          success: true,
          result: { status: 'accepted', turnId: 'input-1', active: true },
        });
        expect(h.requests.map((request) => request.method)).toEqual(['session/history-write']);
        expect(h.dispatcher.getLiveModeDiagnostics()?.sseResponseTimeouts).toBe(0);
        // A duplicate reply from the previous read cannot start another write.
        await h.reads[0]!.reply([await h.receipt()]);
        await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
        expect(h.requests).toHaveLength(1);
        expect(h.reads).toHaveLength(2);
      } finally {
        h.dispatcher.stop();
      }
    }
  );

  it('does not let unrelated replies postpone a pending input recovery', async () => {
    const h = inputRecoveryHarness();
    const pending = h.input();
    try {
      await h.appendFinished.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      const status = h.client.requestMachineStatus();
      await h.waitForAppends(2);
      await h.reads[0]!.reply([machineStatusResponse(h.requests[1]!.id, 'machine-1')]);
      await expect(status).resolves.toMatchObject({ success: true });
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS - 1_000);
      expect(h.reads).toHaveLength(2);
      await h.reads[1]!.reply([await h.receipt()]);
      await expect(pending).resolves.toMatchObject({ success: true });
    } finally {
      h.dispatcher.stop();
    }
  });

  it('renews once for overlapping inputs and retains both original requests', async () => {
    const h = inputRecoveryHarness();
    const first = h.input();
    try {
      await h.appendFinished.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      const second = h.input();
      await h.waitForAppends(2);
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS - 1_000);
      expect(h.reads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
      expect(h.reads).toHaveLength(2);
      await h.reads[1]!.reply([await h.receipt(0), await h.receipt(1)]);
      await expect(Promise.all([first, second])).resolves.toMatchObject([
        { success: true },
        { success: true },
      ]);
      expect(h.requests).toHaveLength(2);
    } finally {
      h.dispatcher.stop();
    }
  });

  it('leaves a healthy SSE read alone after an input receipt arrives', async () => {
    const h = inputRecoveryHarness();
    const pending = h.input();
    try {
      await h.appendFinished.promise;
      await h.reads[0]!.reply([await h.receipt()]);
      await expect(pending).resolves.toMatchObject({ success: true });
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
      expect(h.reads).toHaveLength(1);
      expect(h.dispatcher.getLiveModeDiagnostics()?.transport).toBe('sse');
    } finally {
      h.dispatcher.stop();
    }
  });

  it('starts response recovery only after the request append completes', async () => {
    const h = inputRecoveryHarness(undefined, true);
    const pending = h.input();
    try {
      await h.appendEntered.promise;
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
      expect(h.reads).toHaveLength(1);
      h.appendReleased.resolve();
      await h.appendFinished.promise;
      await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
      expect(h.reads).toHaveLength(2);
      await h.reads[1]!.reply([await h.receipt()]);
      await expect(pending).resolves.toMatchObject({ success: true });
    } finally {
      h.appendReleased.resolve();
      h.dispatcher.stop();
    }
  });

  it.each(['stop', 'cancel', 'pin', 'timeout'] as const)(
    'does not recover an input after %s',
    async (end) => {
      const h = inputRecoveryHarness(
        new LoroStreamsLiveModePolicy(end === 'pin' ? { pin: 'sse' } : {})
      );
      const pending = h.input(end === 'timeout' ? 1_000 : 30_000);
      try {
        await h.appendFinished.promise;
        if (end === 'stop') h.dispatcher.stop();
        if (end === 'cancel') h.client.stop();
        await vi.advanceTimersByTimeAsync(HISTORY_INPUT_RESPONSE_RECOVERY_MS);
        expect(h.reads).toHaveLength(1);
        if (end === 'pin') {
          await h.reads[0]!.reply([await h.receipt()]);
          await expect(pending).resolves.toMatchObject({ success: true });
        } else if (end === 'timeout')
          await expect(pending).resolves.toMatchObject({
            success: false,
            rpcFailure: { source: 'transport', code: 'response_timeout' },
          });
        else await expect(pending).resolves.toBeNull();
      } finally {
        h.dispatcher.stop();
      }
    }
  );

  it('falls back to long-poll when SSE reads keep failing, and still answers pending calls', async () => {
    const transport = mockBrokenSseTransport();
    const traced: Array<{ event: string; details: Record<string, unknown> }> = [];
    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseReadFailureLimit: 3 }),
      trace: (event, details) => traced.push({ event, details }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient,
      responseDispatcher: dispatcher,
    });

    const first = client.requestMachineStatus({ timeoutMs: 60_000 });
    const second = client.requestMachineStatus({ timeoutMs: 60_000 });
    await flushMicrotasks();
    await vi.waitFor(() => expect(streamsClientMockFns.append).toHaveBeenCalledTimes(2));

    const requestIds = streamsClientMockFns.append.mock.calls.map(
      (call) => (JSON.parse((call[0] as { part: { body: string } }).part.body) as { id: string }).id
    );

    // Three SSE reads fail (each separated by the loop's 1s backoff) before the
    // policy gives up on SSE; the read loop keeps retrying SSE until then.
    await vi.advanceTimersByTimeAsync(1000);
    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({ transport: 'sse' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({ transport: 'long-poll' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'long-poll',
      reason: 'sse-read-failures',
      transportSwitches: 1,
    });
    expect(transport.calls.map((call) => call.mode)).toEqual(['auto', 'auto', 'auto', 'long-poll']);
    // Every attempt resumed from the same saved offset; nothing was rewound or skipped.
    expect(transport.calls.map((call) => call.offset)).toEqual(['-1', '-1', '-1', '-1']);

    transport.deliver([
      machineStatusResponse(requestIds[0] ?? '', 'machine-1'),
      machineStatusResponse(requestIds[1] ?? '', 'machine-1'),
    ]);
    await vi.advanceTimersByTimeAsync(0);

    // Both calls registered before the switch are still pending afterwards and
    // resolve with their own response.
    await expect(first).resolves.toEqual(expect.objectContaining({ success: true }));
    await expect(second).resolves.toEqual(expect.objectContaining({ success: true }));
    expect(traced.filter((entry) => entry.event === 'machine rpc live transport changed')).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ transport: 'long-poll', reason: 'sse-read-failures' }),
      }),
    ]);

    dispatcher.stop();
  });

  it('resumes long-poll from the offset the failed SSE reads had already reached', async () => {
    const calls: LiveCall[] = [];
    // Created eagerly so the test controls exactly when the open SSE read dies.
    let releaseSse: () => void = () => {};
    const sseFailure = new Promise<void>((resolve) => {
      releaseSse = resolve;
    });
    streamsClientMockFns.live.mockImplementation(
      (input: { offset: string; mode: string; signal?: AbortSignal }) => {
        calls.push({ offset: input.offset, mode: input.mode });
        if (input.mode !== 'long-poll') {
          return (async function* () {
            // SSE connects and advances the offset, then dies.
            yield { type: 'up_to_date', mode: 'sse', nextOffset: '42', cursor: 'sse-cursor' };
            await sseFailure;
            yield {
              type: 'error',
              mode: 'sse',
              error: { code: 'timeout', message: 'live sse read timed out' },
              retryExhausted: true,
            };
          })();
        }
        return (async function* () {
          yield { type: 'up_to_date', mode: 'long-poll', nextOffset: '42', cursor: 'lp-cursor' };
          await untilAborted(input.signal);
        })();
      }
    );

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
      // The read delivered a batch before failing, so it takes two failures here.
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseReadFailureLimit: 1 }),
    });

    await dispatcher.start();
    await flushMicrotasks();
    releaseSse();
    await vi.advanceTimersByTimeAsync(1000);

    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({ transport: 'long-poll' });
    expect(calls).toEqual([
      { offset: '-1', mode: 'auto' },
      { offset: '42', mode: 'long-poll' },
    ]);

    dispatcher.stop();
  });

  it('falls back when SSE stays connected but pending responses keep timing out', async () => {
    const calls: LiveCall[] = [];
    streamsClientMockFns.live.mockImplementation(
      (input: { offset: string; mode: string; signal?: AbortSignal }) => {
        calls.push({ offset: input.offset, mode: input.mode });
        return (async function* () {
          // A transport-level healthy read: connects, reports up to date, then
          // holds the connection open — but never delivers the responses.
          yield {
            type: 'up_to_date',
            mode: input.mode === 'long-poll' ? 'long-poll' : 'sse',
            nextOffset: '5',
            cursor: 'cursor-5',
          };
          await untilAborted(input.signal);
        })();
      }
    );

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseResponseTimeoutLimit: 2 }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-1',
      streamClient,
      responseDispatcher: dispatcher,
    });

    const first = client.requestMachineStatus({ timeoutMs: 5_000 });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBeNull();
    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'sse',
      sseResponseTimeouts: 1,
    });

    const second = client.requestMachineStatus({ timeoutMs: 5_000 });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(second).resolves.toBeNull();

    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'long-poll',
      reason: 'sse-response-starvation',
    });
    // The stalled SSE read was cut short so the fallback applies now, and it
    // resumed from the offset SSE had reached.
    await flushMicrotasks();
    expect(calls).toEqual([
      { offset: '-1', mode: 'auto' },
      { offset: '5', mode: 'long-poll' },
    ]);

    dispatcher.stop();
  });

  it('sticks to long-poll when the server reports SSE unsupported', async () => {
    const calls: LiveCall[] = [];
    streamsClientMockFns.live.mockImplementation(
      (input: { offset: string; mode: string; signal?: AbortSignal }) => {
        calls.push({ offset: input.offset, mode: input.mode });
        const isFirstRead = calls.length === 1;
        return (async function* () {
          // `auto` downgraded inside the streams client: the events report
          // long-poll even though the read asked for auto.
          yield { type: 'up_to_date', mode: 'long-poll', nextOffset: '3', cursor: 'lp-cursor' };
          if (isFirstRead) {
            // Server closed the poll cycle; the loop reconnects.
            yield { type: 'eof', mode: 'long-poll', nextOffset: '3' };
            return;
          }
          await untilAborted(input.signal);
        })();
      }
    );

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseRetryCooldownMs: 1_000 }),
    });

    await dispatcher.start();
    await flushMicrotasks();

    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'long-poll',
      reason: 'sse-unsupported',
      nextSseProbeAtMs: undefined,
    });

    // Well past the retry cooldown: an unsupported server is a capability, not
    // a transient failure, so SSE is never probed again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.slice(1).every((call) => call.mode === 'long-poll')).toBe(true);

    dispatcher.stop();
  });

  it('keeps the pinned transport when configuration disables the policy', async () => {
    const calls: LiveCall[] = [];
    streamsClientMockFns.live.mockImplementation(
      (input: { offset: string; mode: string; signal?: AbortSignal }) => {
        calls.push({ offset: input.offset, mode: input.mode });
        return (async function* () {
          yield { type: 'up_to_date', mode: 'long-poll', nextOffset: '2', cursor: 'lp-cursor' };
          await untilAborted(input.signal);
        })();
      }
    );

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:client-1',
      liveModePolicy: new LoroStreamsLiveModePolicy({ pin: 'long-poll' }),
    });

    await dispatcher.start();
    await flushMicrotasks();

    expect(calls).toEqual([{ offset: '-1', mode: 'long-poll' }]);
    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'long-poll',
      pinned: 'long-poll',
    });

    dispatcher.stop();
  });

  it('skips upfront ensureJsonStream PUT and passes autoCreate when WebSocket is enabled', async () => {
    const liveCalls: Array<Record<string, unknown>> = [];
    const webSocket = {
      enabled: true as const,
      url: 'https://streams.example.com',
      authPoolKey: 'workspace-1',
    };
    streamsClientMockFns.live.mockImplementation((input: Record<string, unknown>) => {
      liveCalls.push(input);
      return (async function* () {
        yield { type: 'up_to_date', mode: 'ws', nextOffset: '0', cursor: undefined };
        await untilAborted(input.signal as AbortSignal | undefined);
      })();
    });

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
      webSocket,
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res',
      precreateResponseStream: true,
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseReadFailureLimit: 2 }),
    });

    await dispatcher.start();
    await flushMicrotasks();

    expect(streamsClientMockFns.create).not.toHaveBeenCalled();
    expect(liveCalls).toHaveLength(1);
    expect(liveCalls[0]).toMatchObject({
      offset: '-1',
      mode: 'auto',
      webSocket,
      autoCreate: {
        contentType: 'application/json',
        ttlSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
      },
    });
    expect(dispatcher.getLiveModeDiagnostics()).toMatchObject({
      transport: 'sse',
      observedTransport: 'ws',
      transportSwitches: 0,
      consecutiveSseReadFailures: 0,
    });

    dispatcher.stop();
  });

  it('preserves upfront ensureJsonStream PUT and SSE mode when WebSocket is disabled', async () => {
    const liveCalls: Array<Record<string, unknown>> = [];
    streamsClientMockFns.create.mockResolvedValue({
      ok: true,
      result: { status: 201, contentType: 'application/json', nextOffset: '-1', closed: false },
    });
    streamsClientMockFns.live.mockImplementation((input: Record<string, unknown>) => {
      liveCalls.push(input);
      return (async function* () {
        yield { type: 'up_to_date', mode: 'sse', nextOffset: '0', cursor: 'c0' };
        await untilAborted(input.signal as AbortSignal | undefined);
      })();
    });

    const streamClient = createLoroStreamsJsonStreamClient({
      bucketId: 'bucket-1',
      getToken: async () => 'token-1',
      baseUrl: 'https://streams.example.com',
    });
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res',
      precreateResponseStream: true,
      liveModePolicy: new LoroStreamsLiveModePolicy({ sseReadFailureLimit: 2 }),
    });

    await dispatcher.start();
    await flushMicrotasks();

    expect(streamsClientMockFns.create).toHaveBeenCalledTimes(1);
    expect(liveCalls).toHaveLength(1);
    expect(liveCalls[0]).toMatchObject({
      offset: '-1',
      mode: 'auto',
    });
    expect(liveCalls[0]).not.toHaveProperty('webSocket');
    expect(liveCalls[0]).not.toHaveProperty('autoCreate');

    dispatcher.stop();
  });
});

describe('pending RPC deadline', () => {
  // Flush the microtask queue without advancing the (faked) clock, so the
  // response loop can deliver a pushed batch between timer advances.
  const flushMicrotasks = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) {
      await Promise.resolve();
    }
  };

  const registerRefresh = (
    dispatcher: LoroStreamsRpcResponseDispatcher,
    onAcpBinaryProgress: (message: unknown) => void
  ) =>
    dispatcher.registerPending('request-1', {
      machineId: 'machine-1',
      method: 'machine/acp-capabilities-refresh',
      timeoutMs: 1_000,
      startedAtMs: Date.now(),
      onAcpBinaryProgress: onAcpBinaryProgress as never,
    });

  const progressBatch = (nextOffset: string): LoroJsonStreamBatch => ({
    messages: [
      {
        jsonrpc: '2.0',
        id: 'request-1',
        method: 'machine/acp-capabilities-refresh',
        rpcVersion: '1',
        machineId: 'machine-1',
        result: {
          type: 'machine/acp-binary-progress',
          machineId: 'machine-1',
          agentType: 'kimi',
          status: 'downloading',
          percent: 42,
        },
      },
    ],
    nextOffset,
    cursor: `cursor-${nextOffset}`,
    upToDate: true,
  });

  it('measures silence, so a reporting download cannot expire its own request', async () => {
    // The startup budget excludes runtime download on the stated grounds that
    // progress frames keep resetting this deadline. With an absolute timer that
    // was simply false: a download slower than the budget expired the very
    // request that was reporting it, and the user got a client-side timeout
    // instead of the machine's answer.
    vi.useFakeTimers();
    try {
      const fake = createFakeStreamClient();
      const dispatcher = new LoroStreamsRpcResponseDispatcher({
        workspaceId: 'workspace-1',
        streamClient: fake.streamClient,
        responseStreamId: 'workspace-1:rpc:res:client-1',
      });
      await dispatcher.start();
      await flushMicrotasks();

      const progress: unknown[] = [];
      let settled = false;
      const pending = registerRefresh(dispatcher, (message) => progress.push(message)).then(
        (value) => {
          settled = true;
          return value;
        }
      );

      for (let elapsed = 0; elapsed < 5_000; elapsed += 800) {
        await vi.advanceTimersByTimeAsync(800);
        fake.pushBatch(progressBatch(String(elapsed)));
        await flushMicrotasks();
      }

      // Five seconds on a one-second deadline, and still in flight.
      expect(progress).toHaveLength(7);
      expect(settled).toBe(false);

      dispatcher.stop();
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still gives up once the machine goes quiet', async () => {
    // The point of re-arming is that silence, not elapsed work, is what a
    // dead daemon looks like. A machine that stops reporting must still expire.
    vi.useFakeTimers();
    try {
      const fake = createFakeStreamClient();
      const dispatcher = new LoroStreamsRpcResponseDispatcher({
        workspaceId: 'workspace-1',
        streamClient: fake.streamClient,
        responseStreamId: 'workspace-1:rpc:res:client-1',
      });
      await dispatcher.start();
      await flushMicrotasks();

      const pending = registerRefresh(dispatcher, () => {});

      await vi.advanceTimersByTimeAsync(800);
      fake.pushBatch(progressBatch('1'));
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(800);
      await flushMicrotasks();
      // 1.6s total, but only 0.8s since the last frame.
      await expect(Promise.race([pending, Promise.resolve('pending')])).resolves.toBe('pending');

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toBeNull();

      dispatcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pre-creates fresh random UUID responseStreamId with ensureJsonStream before readJsonLive', async () => {
    const ops: string[] = [];
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async (streamId) => {
        ops.push(`ensure:${streamId}`);
      }),
      appendJson: vi.fn(async () => 'next-offset'),
      readJsonLive: vi.fn(async (streamId, state, _onBatch, options) => {
        ops.push(`read:${streamId}:${state.nextOffset}`);
        await new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        );
      }),
    };
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(ops.length).toBeGreaterThanOrEqual(2));
    const responseStreamId = dispatcher.getResponseStreamId();
    expect(ops).toEqual([`ensure:${responseStreamId}`, `read:${responseStreamId}:-1`]);
    dispatcher.stop();
  });

  it('skips pre-creating when responseStreamId is caller-supplied', async () => {
    const ops: string[] = [];
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async (streamId) => {
        ops.push(`ensure:${streamId}`);
      }),
      appendJson: vi.fn(async () => 'next-offset'),
      readJsonLive: vi.fn(async (streamId, state, _onBatch, options) => {
        ops.push(`read:${streamId}:${state.nextOffset}`);
        await new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        );
      }),
    };
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:explicit-1',
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(ops).toHaveLength(1));
    expect(ops).toEqual(['read:workspace-1:rpc:res:explicit-1:-1']);
    dispatcher.stop();
  });
});

describe('LoroStreamsRpcResponseDispatcher response loop', () => {
  it('keeps reading responses when recreating a missing response stream fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let ensureCalls = 0;
      let reads = 0;
      const streamClient: LoroStreamsJsonStreamClient = {
        ensureJsonStream: vi.fn(async () => {
          ensureCalls += 1;
          if (ensureCalls === 1) throw new Error('synthetic gateway unavailable');
        }),
        appendJson: vi.fn(async () => 'next-offset'),
        readJsonLive: vi.fn(async (_streamId, _state, _onBatch, options) => {
          reads += 1;
          if (reads <= 2) throw new LoroStreamsGatewayError('stream not found', 404);
          await new Promise((_resolve, reject) =>
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            })
          );
        }),
      };
      const dispatcher = new LoroStreamsRpcResponseDispatcher({
        workspaceId: 'workspace-1',
        streamClient,
        responseStreamId: 'workspace-1:rpc:res:client-1',
      });

      await dispatcher.start();
      await vi.waitFor(() => expect(ensureCalls).toBe(1));
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(reads).toBe(3));
      expect(ensureCalls).toBe(2);
      dispatcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LoroStreamsMachineRpcClient proxyCall and callRaw', () => {
  it('uses proxyCall without opening a response stream and falls back lazily to streamClient', async () => {
    const appended: unknown[] = [];
    let readStarted = 0;
    let dispatcher: LoroStreamsRpcResponseDispatcher | undefined;
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async (_streamId, payload) => {
        appended.push(payload);
        const req = payload as { id: string; method: string; machineId: string };
        await dispatcher?.acceptAuthenticatedResponse({
          jsonrpc: '2.0',
          id: req.id,
          rpcVersion: '1',
          machineId: req.machineId,
          method: req.method as 'session/cancel',
          result: {
            type: 'session/cancel_response',
            sessionId: 'session-fallback',
            success: true,
          },
        });
        return 'next-offset';
      }),
      readJsonLive: vi.fn(async (_streamId, _state, _onBatch, options) => {
        readStarted += 1;
        await new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        );
      }),
    };
    dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:proxy-test',
    });

    const proxyOutcomes: Array<
      | { ok: true; result: unknown }
      | { ok: false; error: string; code?: string }
      | 'fallback'
      | null
    > = [
      {
        ok: true,
        result: {
          type: 'session/cancel_response',
          sessionId: 'session-proxy',
          success: true,
        },
      },
      'fallback',
    ];
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-remote',
      streamClient,
      responseDispatcher: dispatcher,
      proxyCall: async () => proxyOutcomes.shift() ?? null,
    });

    try {
      await client.start();
      expect(readStarted).toBe(0);

      const proxied = await client.requestSessionCancel({
        sessionId: 'session-proxy' as SessionId,
        turnId: 'turn-1',
        timeoutMs: 5_000,
      });
      expect(proxied).toMatchObject({ sessionId: 'session-proxy', success: true });
      expect(readStarted).toBe(0);
      expect(appended).toHaveLength(0);

      const fallback = await client.requestSessionCancel({
        sessionId: 'session-fallback' as SessionId,
        turnId: 'turn-2',
        timeoutMs: 5_000,
      });
      expect(fallback).toMatchObject({ sessionId: 'session-fallback', success: true });
      expect(appended).toHaveLength(1);
    } finally {
      client.stop();
      dispatcher.stop();
    }
  });

  it('sends the exact signed control envelope without proxy rewriting or unsigned fallback', async () => {
    let dispatcher: LoroStreamsRpcResponseDispatcher;
    let appended: unknown;
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: async () => {},
      appendJson: async (_, payload) => {
        appended = payload;
        const req = payload as {
          id: string;
          machineId: string;
          method: 'session/steer' | 'session/cancel';
        };
        await dispatcher.acceptAuthenticatedResponse({
          jsonrpc: '2.0',
          rpcVersion: '1',
          machineId: req.machineId,
          method: req.method,
          id: req.id,
          result:
            req.method === 'session/steer'
              ? {
                  type: 'session/steer_response',
                  sessionId: 'session-x',
                  userTurnId: 'steer',
                  applied: false,
                  disposition: 'delivery-unknown',
                  recoveryOwned: true,
                }
              : { type: 'session/cancel_response', sessionId: 'session-x', success: true },
        });
        return 'next';
      },
      readJsonLive: async (_stream, _cursor, _onBatch, opts) => {
        await new Promise<never>((_, reject) =>
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        );
        throw new Error('unreachable');
      },
    };
    dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'ws',
      streamClient,
      responseStreamId: 'ws:rpc:res:a',
    });
    let signed = '';
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'ws',
      machineId: 'dest',
      streamClient,
      responseDispatcher: dispatcher,
      proxyCall: async () => {
        throw new Error('cannot proxy signed control');
      },
      signSessionControl: async (intent, id) => {
        signed = intent;
        expect(JSON.parse(intent)).toMatchObject({
          id,
          machineId: 'dest',
          workspaceId: 'ws',
          replyTo: 'ws:rpc:res:a',
          params: { sessionId: 'session-x' },
        });
        return 'one-use';
      },
    });
    try {
      await client.start();
      expect(
        await client.requestSessionCancel({ sessionId: 'session-x' as SessionId, turnId: 'turn' })
      ).toMatchObject({ success: true });
      expect(JSON.parse(signed)).toMatchObject({
        method: 'session/cancel',
        params: { turnId: 'turn' },
      });
      expect(appended).toEqual({
        ...JSON.parse(signed),
        params: { intent: signed, requestToken: 'one-use' },
      });
      expect(
        await client.requestSessionSteer({
          sessionId: 'session-x',
          expectedTurnId: 'turn',
          userTurnId: 'steer',
          userId: 'owner',
          timestamp: '2026-07-11T00:00:00.000Z',
          inputConfig: { prompt: 'change direction' },
        })
      ).toMatchObject({ disposition: 'delivery-unknown', recoveryOwned: true });
      const steer = JSON.parse(signed);
      expect(steer.expiresAt - steer.sentAt).toBeGreaterThan(15000);
    } finally {
      client.stop();
      dispatcher.stop();
    }
  });

  it('callRaw forwards validated requests over a shared responseDispatcher and preserves raw outcomes', async () => {
    let dispatcher: LoroStreamsRpcResponseDispatcher | undefined;
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async (_streamId, payload) => {
        const req = payload as { id: string; method: string; machineId: string };
        await dispatcher?.acceptAuthenticatedResponse({
          jsonrpc: '2.0',
          id: req.id,
          rpcVersion: '1',
          machineId: req.machineId,
          method: req.method as 'machine/status',
          result: {
            type: 'machine/status_response',
            machineId: req.machineId,
            success: true,
          },
        });
        return 'next-offset';
      }),
      readJsonLive: vi.fn(async (_streamId, _state, _onBatch, options) => {
        await new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        );
      }),
    };
    dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:raw-test',
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-remote',
      streamClient,
      responseDispatcher: dispatcher,
    });

    try {
      const expired = await client.callRaw({
        method: 'machine/status',
        params: {},
        timeoutMs: 5_000,
        expiresAt: Date.now() - 1_000,
      });
      expect(expired).toBeNull();
      expect(streamClient.appendJson).not.toHaveBeenCalled();

      const explicitExpiresAt = Date.now() + 2_500;
      const outcome = await client.callRaw({
        method: 'machine/status',
        params: {},
        timeoutMs: 5_000,
        expiresAt: explicitExpiresAt,
      });
      expect(outcome).toEqual({
        ok: true,
        result: {
          type: 'machine/status_response',
          machineId: 'machine-remote',
          success: true,
        },
      });
      expect(streamClient.appendJson).toHaveBeenCalledWith(
        'workspace-1:rpc:req:machine-remote',
        expect.objectContaining({ expiresAt: explicitExpiresAt })
      );
    } finally {
      client.stop();
      dispatcher.stop();
    }
  });

  it('wake() aborts a half-open live read and resolves in-flight RPCs on the renewed connection', async () => {
    let readCalls = 0;
    let firstAborted = false;
    let pendingRequestId: string | undefined;
    let markFirstReadStarted: () => void = () => {};
    const firstReadStarted = new Promise<void>((resolve) => {
      markFirstReadStarted = resolve;
    });
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async (_streamId, payload) => {
        pendingRequestId = (payload as { id: string }).id;
        return '1';
      }),
      readJsonLive: vi.fn(async (_streamId, _state, onBatch, options) => {
        readCalls += 1;
        if (readCalls === 1) {
          markFirstReadStarted();
          await new Promise<void>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                firstAborted = true;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              },
              { once: true }
            );
          });
          return;
        }
        await onBatch({
          messages: [
            {
              jsonrpc: '2.0',
              id: pendingRequestId,
              rpcVersion: '1',
              machineId: 'machine-remote',
              method: 'machine/preview-control',
              result: {
                type: 'machine/preview-control_response',
                machineId: 'machine-remote',
                success: true,
                runtimeNonce: '00000000-0000-4000-8000-000000000099',
              },
            },
          ],
          nextOffset: '2',
          upToDate: true,
        });
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('stopped')), {
            once: true,
          });
        });
      }),
    };
    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'workspace-1',
      streamClient,
      responseStreamId: 'workspace-1:rpc:res:wake-test',
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId: 'machine-remote',
      streamClient,
      responseDispatcher: dispatcher,
    });

    try {
      const responsePromise = client.requestPreviewControl({ timeoutMs: 5_000 });
      await firstReadStarted;
      await vi.waitFor(() => {
        expect(pendingRequestId).toBeDefined();
      });
      dispatcher.wake();
      await expect(responsePromise).resolves.toMatchObject({
        type: 'machine/preview-control_response',
        machineId: 'machine-remote',
        success: true,
        runtimeNonce: '00000000-0000-4000-8000-000000000099',
      });
      expect(firstAborted).toBe(true);
      expect(readCalls).toBeGreaterThanOrEqual(2);
    } finally {
      client.stop();
      dispatcher.stop();
    }
  });

  it('excludes Code Collab v3 local handshake from Streams RPC while enabling remote v3 methods on plain Streams only', async () => {
    const { LoroStreamsRpcMethodSchema, isOwnerScopedEncryptedRpcMethod } =
      await import('../src/rpc');
    const { isEncryptedMachineClientMethod } = await import('../src/e2ee-read-adapter');

    expect(LoroStreamsRpcMethodSchema.safeParse('code-collab/v3-context').success).toBe(false);
    expect(isOwnerScopedEncryptedRpcMethod('code-collab/v3-context')).toBe(false);
    expect(isEncryptedMachineClientMethod('code-collab/v3-context', {})).toBe(false);

    for (const method of [
      'code-collab/v3-query',
      'code-collab/v3-read',
      'code-collab/v3-diff',
      'code-collab/v3-diff-read',
      'code-collab/v3-save',
    ]) {
      expect(LoroStreamsRpcMethodSchema.safeParse(method).success).toBe(true);
      expect(isOwnerScopedEncryptedRpcMethod(method)).toBe(true);
      expect(isEncryptedMachineClientMethod(method, {})).toBe(false);
    }
    expect(isOwnerScopedEncryptedRpcMethod('code-collab/open-text')).toBe(true);
  });

  it('enforces exact plain Streams byte budgets, Ed25519 PoP proofs, strict replyTo, list allowlist, raw response limits, and facade transport contracts for Code Collab v3', async () => {
    const {
      LoroStreamsMachineRpcClient,
      LoroStreamsRpcResponseDispatcher,
      decryptCodeCollabV2RpcPayload,
      encryptCodeCollabV2RpcPayload,
    } = await import('../src/rpc');
    const {
      CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
      createEd25519CodeCollabV3ProofSigner,
      createPlainStreamsCodeCollabV3RequestMeasurer,
      createPlainStreamsCodeCollabV3Transport,
      isValidPlainStreamsCodeCollabV3ReplyTo,
      splitTopLevelJsonItemByteLengths,
    } = await import('../src/code-collab-v3-streams');
    const { buildCodeCollabV3PopSigningInput } = await import('@lody/shared/code-collab-v3');

    const encoder = new TextEncoder();
    const itemA = JSON.stringify({ id: 'a', text: 'hello "world" 中' });
    const itemB = JSON.stringify({ id: 'b', nested: [1, 2, { k: 'v' }] });
    const batchBytes = encoder.encode(`  [ ${itemA} , \n ${itemB} ] `);
    expect(splitTopLevelJsonItemByteLengths(batchBytes)).toEqual([
      encoder.encode(itemA).byteLength,
      encoder.encode(itemB).byteLength,
    ]);
    expect(isValidPlainStreamsCodeCollabV3ReplyTo('ws-plain:rpc:res', 'ws-plain', 'm-1')).toBe(
      false
    );
    expect(
      isValidPlainStreamsCodeCollabV3ReplyTo('ws-plain:rpc:res:client-v3', 'ws-plain', 'm-1')
    ).toBe(true);
    expect(
      isValidPlainStreamsCodeCollabV3ReplyTo('ws-plain:rpc:res:m-1:nonce-1', 'ws-plain', 'm-1')
    ).toBe(true);
    expect(
      isValidPlainStreamsCodeCollabV3ReplyTo('ws-plain:rpc:res:m-other:nonce-1', 'ws-plain', 'm-1')
    ).toBe(false);

    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const guestSignProof = createEd25519CodeCollabV3ProofSigner({
      callerDeviceId: 'dev-guest-1',
      privateKey: keyPair.privateKey,
      getGrant: async () => ({
        kind: 'session-read-pop-v1',
        authGeneration: 'gen-1',
        grantToken: 'grant-guest-1',
        expiresAt: Date.now() + 60_000,
      }),
    });

    const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const appendedRaw: string[] = [];
    const hooks: {
      pushBatch?: (batch: LoroJsonStreamBatch) => Promise<void> | void;
      closeStream?: () => void;
    } = {};
    const streamClosed = new Promise<void>((resolve) => {
      hooks.closeStream = resolve;
    });

    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: async () => {},
      appendJson: async (_streamId, value) => {
        appendedRaw.push(JSON.stringify(value));
        return '1';
      },
      appendRawJson: async (_streamId, body) => {
        appendedRaw.push(body);
        return '1';
      },
      readJsonLive: async (_streamId, _state, onBatch, opts) => {
        hooks.pushBatch = onBatch;
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          void streamClosed.then(resolve);
        });
      },
    };

    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      workspaceId: 'ws-plain',
      responseStreamId: 'ws-plain:rpc:res:client-v3',
      streamClient,
      precreateResponseStream: false,
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'ws-plain',
      machineId: 'm-1',
      streamClient,
      responseDispatcher: dispatcher,
    });

    try {
      const ctxRejected = await client.requestCodeCollabV3Remote({
        method: 'code-collab/v3-context' as unknown as 'code-collab/v3-query',
        params: { sessionId: 'sess-1' },
        signProof: guestSignProof,
      });
      expect(ctxRejected).toEqual({ status: 'error', code: 'invalid_request' });
      expect(appendedRaw).toHaveLength(0);

      const saveReadRejected = await client.requestCodeCollabV3Remote({
        method: 'code-collab/v3-save',
        params: {
          sessionId: 'sess-1',
          rootId: 'main',
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          op: 'status',
          saveId: '0123456789abcdef0123456789abcdef',
        },
        signProof: guestSignProof,
      });
      expect(saveReadRejected).toEqual({ status: 'error', code: 'permission_denied' });
      expect(appendedRaw).toHaveLength(0);

      const queryPromise = client.requestCodeCollabV3Query({
        ownerSessionId: 'owner-1',
        signProof: guestSignProof,
        params: {
          sessionId: 'sess-child-1',
          rootId: 'main',
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
        },
        timeoutMs: 5_000,
      });

      while (appendedRaw.length < 1 || !hooks.pushBatch) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const wireReqText = appendedRaw[0]!;
      const wireReq = JSON.parse(wireReqText);
      expect(wireReq.method).toBe('code-collab/v3-query');
      expect(wireReq.params.type).toBe('code-collab-v2-content-envelope');
      const decryptedReq = (await decryptCodeCollabV2RpcPayload(wireReq.params, 'owner-1')) as {
        v3Proof: {
          version: 1;
          kind: 'session-read-pop-v1' | 'machine-write-pop-v1';
          callerDeviceId: string;
          authGeneration: string;
          requestId: string;
          replyTo: string;
          expiresAt: number;
          intentDigest: string;
          grantToken: string;
          popSignature: string;
        };
        params: { sessionId: string; kind: string; path: string };
      };
      expect(decryptedReq.v3Proof.callerDeviceId).toBe('dev-guest-1');
      expect(decryptedReq.v3Proof.requestId).toBe(wireReq.id);
      expect(decryptedReq.v3Proof.replyTo).toBe(wireReq.replyTo);
      expect(decryptedReq.v3Proof.expiresAt).toBe(wireReq.expiresAt);
      expect(decryptedReq.v3Proof.intentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const expectedSigningInput = buildCodeCollabV3PopSigningInput({
        kind: decryptedReq.v3Proof.kind,
        callerDeviceId: decryptedReq.v3Proof.callerDeviceId,
        workspaceId: wireReq.workspaceId,
        machineId: wireReq.machineId,
        sessionId: decryptedReq.params.sessionId,
        ownerSessionId: 'owner-1',
        authGeneration: decryptedReq.v3Proof.authGeneration,
        requestId: wireReq.id,
        method: 'code-collab/v3-query',
        replyTo: wireReq.replyTo,
        expiresAt: wireReq.expiresAt,
        intentDigest: decryptedReq.v3Proof.intentDigest,
      });
      const sigBytes = Buffer.from(decryptedReq.v3Proof.popSignature, 'base64url');
      const sigOk = await crypto.subtle.verify(
        'Ed25519',
        keyPair.publicKey,
        sigBytes,
        new Uint8Array(expectedSigningInput)
      );
      expect(sigOk).toBe(true);

      const exactMeasurer = createPlainStreamsCodeCollabV3RequestMeasurer({
        id: wireReq.id,
        method: 'code-collab/v3-query',
        rpcVersion: wireReq.rpcVersion,
        workspaceId: wireReq.workspaceId,
        machineId: wireReq.machineId,
        sentAt: wireReq.sentAt,
        expiresAt: wireReq.expiresAt,
        replyTo: wireReq.replyTo,
        ownerSessionId: 'owner-1',
      });
      expect(exactMeasurer(decryptedReq)).toBe(encoder.encode(wireReqText).byteLength);

      const okPage = {
        status: 'ok' as const,
        revision: 'rev-1',
        entries: [{ name: 'README.md', kind: 'file' as const }],
        nextCursor: null,
        coverage: 'complete' as const,
        consistency: 'live' as const,
      };
      const encryptedReply = {
        jsonrpc: '2.0',
        id: wireReq.id,
        method: 'code-collab/v3-query',
        rpcVersion: '1',
        machineId: 'm-1',
        result: await encryptCodeCollabV2RpcPayload('owner-1', okPage),
      };
      const replyBytes = encoder.encode(JSON.stringify(encryptedReply)).byteLength;
      await hooks.pushBatch({
        messages: [encryptedReply],
        messageByteLengths: [replyBytes],
        upToDate: true,
      });
      expect(await queryPromise).toEqual(okPage);

      const oversizedPromise = client.requestCodeCollabV3Query({
        ownerSessionId: 'owner-1',
        signProof: guestSignProof,
        params: {
          sessionId: 'sess-child-1',
          rootId: 'main',
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
        },
        timeoutMs: 5_000,
      });
      while (appendedRaw.length < 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const req2 = JSON.parse(appendedRaw[1]!);
      await hooks.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: req2.id,
            method: 'code-collab/v3-query',
            rpcVersion: '1',
            machineId: 'm-1',
            result: await encryptCodeCollabV2RpcPayload('owner-1', okPage),
          },
        ],
        messageByteLengths: [CODE_COLLAB_V3_MAX_MESSAGE_BYTES + 1],
        upToDate: true,
      });
      expect(await oversizedPromise).toEqual({ status: 'error', code: 'unavailable' });

      const beforeCount = appendedRaw.length;
      const hugePaths = Array.from({ length: 128 }, (_, i) => `${'a'.repeat(2000)}/${i}.txt`);
      const oversizedReqResult = await client.requestCodeCollabV3Query({
        ownerSessionId: 'owner-1',
        signProof: guestSignProof,
        params: {
          sessionId: 'sess-child-1',
          rootId: 'main',
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          kind: 'check',
          paths: hugePaths,
        },
        timeoutMs: 5_000,
      });
      expect(oversizedReqResult).toEqual({ status: 'error', code: 'invalid_request' });
      expect(appendedRaw.length).toBe(beforeCount);

      let trustedCtx = {
        hostInstance: HOST_A,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3StreamsBrowse: 1,
          codeCollabV3StreamsDiffList: 1,
        },
      };
      let revoked = false;
      const attempts: string[] = [];
      const transport = createPlainStreamsCodeCollabV3Transport({
        ownerSessionId: 'owner-1',
        getTrustedRemoteContext: () => trustedCtx,
        signProof: guestSignProof,
        isRevoked: () => revoked,
        onContextMismatch: () => {
          trustedCtx = { ...trustedCtx, hostInstance: HOST_B, capabilityGeneration: 2 };
        },
        client: {
          requestCodeCollabV3Query: async ({ params }) => {
            attempts.push(params.hostInstance);
            if (params.hostInstance === HOST_A) {
              return {
                status: 'error',
                code: 'context_mismatch',
                hostInstance: 'f'.repeat(32),
                capabilityGeneration: 99,
                capabilities: {
                  codeCollabV3StreamsBrowse: 1,
                  codeCollabV3StreamsDiffList: 1,
                },
              };
            }
            return okPage;
          },
          requestCodeCollabV3Read: async () => ({
            status: 'error',
            code: 'unsupported_before_dispatch',
          }),
          requestCodeCollabV3Diff: async () => ({
            status: 'ok',
            revision: 'drev-1',
            comparisonId: 'cmp-1',
            entries: [],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'snapshot',
          }),
          requestCodeCollabV3DiffRead: async () => ({
            status: 'error',
            code: 'unsupported_before_dispatch',
          }),
          requestCodeCollabV3Remote: async () => ({
            status: 'error',
            code: 'unsupported_before_dispatch',
          }),
        },
      });

      const retriedOk = await transport.query({
        sessionId: 'sess-1',
        rootId: 'main',
        kind: 'dir',
        path: '',
      });
      expect(retriedOk).toEqual(okPage);
      expect(attempts).toEqual([HOST_A, HOST_B]);
      trustedCtx = { ...trustedCtx, hostInstance: HOST_A, capabilityGeneration: 1 };
      expect(
        await transport.query({
          sessionId: 'sess-1',
          rootId: 'main',
          kind: 'dir',
          path: '',
          ifRevision: 'old-rev',
        })
      ).toEqual({ status: 'error', code: 'context_mismatch' });
      expect(attempts).toEqual([HOST_A, HOST_B, HOST_A]);

      expect(
        await transport.diff({
          sessionId: 'sess-1',
          rootId: 'main',
          source: { kind: 'current' },
          focusPath: 'README.md',
        } as unknown as Parameters<typeof transport.diff>[0])
      ).toBeNull();
      expect(
        await transport.diff({
          sessionId: 'sess-1',
          rootId: 'main',
          source: { kind: 'current' },
          deltaFrom: 'old',
        } as unknown as Parameters<typeof transport.diff>[0])
      ).toEqual({ status: 'error', code: 'invalid_request' });
      expect(
        await transport.read({
          sessionId: 'sess-1',
          rootId: 'main',
          handle: 'fh-1',
          offset: 0,
          length: 16,
        })
      ).toBeNull();

      revoked = true;
      expect(
        await transport.diff({
          sessionId: 'sess-1',
          rootId: 'main',
          source: { kind: 'current' },
        })
      ).toEqual({ status: 'error', code: 'permission_denied' });
    } finally {
      hooks.closeStream?.();
      client.stop();
      dispatcher.stop();
    }
  });

  it('supports capability-gated plain Streams query(file), read, diff detail, diff-read with Ed25519 PoP, default raw+gzip encodings, and keeps save disabled', async () => {
    const { createEd25519CodeCollabV3ProofSigner, createPlainStreamsCodeCollabV3Transport } =
      await import('../src/code-collab-v3-streams');
    const { buildCodeCollabV3PopSigningInput } = await import('@lody/shared/code-collab-v3');

    const HOST_A = 'a'.repeat(32);
    const keyPair = (await crypto.subtle.generateKey('Ed25519', false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const signProof = createEd25519CodeCollabV3ProofSigner({
      callerDeviceId: 'dev_guest_read',
      privateKey: keyPair.privateKey,
      getGrant: async () => ({
        kind: 'session-read-pop-v1',
        authGeneration: 'gen-read-1',
        grantToken: 'grant-read-1',
        expiresAt: Date.now() + 60_000,
      }),
    });

    const sampleBytes = new TextEncoder().encode('hello remote body');
    const sampleDigest = `sha256:${Buffer.from(
      await crypto.subtle.digest('SHA-256', sampleBytes)
    ).toString('hex')}`;
    const sampleB64 = Buffer.from(sampleBytes).toString('base64');

    const appendedRaw: string[] = [];
    const hooks: {
      pushBatch?: (batch: {
        messages: unknown[];
        offset: string;
        cursor?: string;
        upToDate: boolean;
      }) => void;
      closeStream?: () => void;
    } = {};
    const streamClosed = new Promise<void>((resolve) => {
      hooks.closeStream = resolve;
    });
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: async () => {},
      appendJson: async (_streamId, payload) => {
        appendedRaw.push(JSON.stringify(payload));
        return '1';
      },
      appendRawJson: async (_streamId, body) => {
        appendedRaw.push(body);
        return '1';
      },
      readJsonLive: async (_streamId, _state, onBatch, opts) => {
        hooks.pushBatch = onBatch;
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          void streamClosed.then(resolve);
        });
      },
    };

    const dispatcher = new LoroStreamsRpcResponseDispatcher({
      streamClient,
      workspaceId: 'ws-1',
      responseStreamId: 'ws-1:rpc:res:guest-body',
      precreateResponseStream: false,
    });
    const client = new LoroStreamsMachineRpcClient({
      streamClient,
      workspaceId: 'ws-1',
      machineId: 'machine-1',
      responseDispatcher: dispatcher,
    });

    const observedMethods: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];

    const respondToLastRequest = async (replyPayload: unknown): Promise<void> => {
      await vi.waitFor(() => {
        expect(appendedRaw.length).toBeGreaterThan(observedMethods.length);
        expect(hooks.pushBatch).toBeDefined();
      });
      const callIdx = observedMethods.length;
      const wireReq = JSON.parse(appendedRaw[callIdx]!) as {
        id: string;
        method:
          | 'code-collab/v3-query'
          | 'code-collab/v3-read'
          | 'code-collab/v3-diff'
          | 'code-collab/v3-diff-read'
          | 'code-collab/v3-save';
        workspaceId: string;
        machineId: string;
        replyTo: string;
        expiresAt: number;
        params: Parameters<typeof decryptCodeCollabV2RpcPayload>[0];
      };
      const decryptedReq = (await decryptCodeCollabV2RpcPayload(wireReq.params, 'owner-1')) as {
        v3Proof: {
          kind: 'session-read-pop-v1' | 'machine-write-pop-v1';
          callerDeviceId: string;
          authGeneration: string;
          requestId: string;
          replyTo: string;
          expiresAt: number;
          intentDigest: string;
          popSignature: string;
        };
        params: Record<string, unknown>;
      };
      const signingInput = buildCodeCollabV3PopSigningInput({
        kind: decryptedReq.v3Proof.kind,
        callerDeviceId: decryptedReq.v3Proof.callerDeviceId,
        workspaceId: wireReq.workspaceId,
        machineId: wireReq.machineId,
        sessionId: String(decryptedReq.params.sessionId),
        ownerSessionId: 'owner-1',
        authGeneration: decryptedReq.v3Proof.authGeneration,
        requestId: wireReq.id,
        method: wireReq.method,
        replyTo: wireReq.replyTo,
        expiresAt: wireReq.expiresAt,
        intentDigest: decryptedReq.v3Proof.intentDigest,
      });
      const sigOk = await crypto.subtle.verify(
        'Ed25519',
        keyPair.publicKey,
        Buffer.from(decryptedReq.v3Proof.popSignature, 'base64url'),
        new Uint8Array(signingInput)
      );
      expect(sigOk).toBe(true);
      observedMethods.push({ method: wireReq.method, params: decryptedReq.params });

      const replyEnvelope = await encryptCodeCollabV2RpcPayload('owner-1', replyPayload);
      hooks.pushBatch?.({
        messages: [
          {
            jsonrpc: '2.0',
            id: wireReq.id,
            method: wireReq.method,
            rpcVersion: '1',
            machineId: 'machine-1',
            result: replyEnvelope,
          },
        ],
        offset: String(callIdx + 1),
        upToDate: true,
      });
    };

    try {
      let revoked = false;
      const transport = createPlainStreamsCodeCollabV3Transport({
        client,
        ownerSessionId: 'owner-1',
        signProof,
        isRevoked: () => revoked,
        getTrustedRemoteContext: () => ({
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3StreamsFiles: 1,
            codeCollabV3StreamsDiff: 1,
            codeCollabV3StreamsSave: 1,
          },
        }),
      });

      expect(await transport.getSupportedCapabilities()).toEqual({
        codeCollabV3StreamsBrowse: 1,
        codeCollabV3StreamsDiffList: 1,
        codeCollabV3StreamsFiles: 1,
        codeCollabV3StreamsDiff: 1,
      });
      expect(
        await transport.save({
          sessionId: 'sess-1',
          rootId: 'main',
          op: 'status',
          saveId: HOST_A,
        })
      ).toBeNull();

      const queryFilePromise = transport.query({
        sessionId: 'sess-1',
        rootId: 'main',
        kind: 'file',
        path: 'src/app.rs',
        inlineBudgetBytes: 4096,
      });
      await respondToLastRequest({
        status: 'ok',
        file: {
          handle: 'fh:src/app.rs',
          version: 'ver-1',
          rawBytes: sampleBytes.byteLength,
          kind: 'text',
          digest: sampleDigest,
          blockBytes: 65536,
        },
        inlineBlocks: [
          {
            version: 'ver-1',
            offset: 0,
            rawLength: sampleBytes.byteLength,
            totalBytes: sampleBytes.byteLength,
            encoding: 'raw',
            encodedLength: sampleBytes.byteLength,
            blockDigest: sampleDigest,
            data: sampleB64,
          },
        ],
        nextOffset: null,
      });
      const qFileRes = await queryFilePromise;
      expect(qFileRes).toMatchObject({
        status: 'ok',
        file: { handle: 'fh:src/app.rs' },
        nextOffset: null,
      });
      expect(observedMethods[0]?.params.acceptEncodings).toEqual(['raw', 'gzip']);

      const readPromise = transport.read({
        sessionId: 'sess-1',
        rootId: 'main',
        handle: 'fh:src/app.rs',
        offset: 0,
        length: 65536,
      });
      await respondToLastRequest({
        status: 'ok',
        blocks: [
          {
            version: 'ver-1',
            offset: 0,
            rawLength: sampleBytes.byteLength,
            totalBytes: sampleBytes.byteLength,
            encoding: 'raw',
            encodedLength: sampleBytes.byteLength,
            blockDigest: sampleDigest,
            data: sampleB64,
          },
        ],
        nextOffset: null,
      });
      const readRes = await readPromise;
      expect(readRes).toMatchObject({ status: 'ok', nextOffset: null });
      expect(observedMethods[1]?.params.acceptEncodings).toEqual(['raw', 'gzip']);

      const diffDetailPromise = transport.diff({
        sessionId: 'sess-1',
        rootId: 'main',
        source: { kind: 'current' },
        path: 'src/app.rs',
        inlineBudgetBytes: 4096,
      });
      await respondToLastRequest({
        status: 'ok',
        comparisonId: 'cmp_1',
        details: [
          {
            path: 'src/app.rs',
            base: null,
            head: {
              handle: 'dh:src/app.rs',
              version: 'hver-1',
              rawBytes: sampleBytes.byteLength,
              digest: sampleDigest,
              blockBytes: 65536,
            },
            inlinePatch: {
              segment: {
                comparisonId: 'cmp_1',
                path: 'src/app.rs',
                segmentIndex: 0,
                handle: 'ph:src/app.rs',
                version: 'pver-1',
                rawBytes: sampleBytes.byteLength,
                digest: sampleDigest,
                blockBytes: 65536,
                oldStartLine: 1,
                oldLineCount: 1,
                newStartLine: 1,
                newLineCount: 1,
                skippedLines: 0,
                continued: false,
              },
              blocks: [
                {
                  version: 'pver-1',
                  offset: 0,
                  rawLength: sampleBytes.byteLength,
                  totalBytes: sampleBytes.byteLength,
                  encoding: 'raw',
                  encodedLength: sampleBytes.byteLength,
                  blockDigest: sampleDigest,
                  data: sampleB64,
                },
              ],
            },
          },
        ],
        nextCursor: null,
      });
      const diffDetailRes = await diffDetailPromise;
      expect(diffDetailRes).toMatchObject({
        status: 'ok',
        comparisonId: 'cmp_1',
        nextCursor: null,
      });
      expect(observedMethods[2]?.params.acceptEncodings).toEqual(['raw', 'gzip']);

      const diffReadPromise = transport.diffRead({
        sessionId: 'sess-1',
        rootId: 'main',
        comparisonId: 'cmp_1',
        reads: [
          { handle: 'dh:src/app.rs', offset: 0, length: sampleBytes.byteLength },
          { handle: 'dh:missing', offset: 0, length: 16 },
        ],
      });
      await respondToLastRequest({
        status: 'ok',
        results: [
          {
            index: 0,
            blocks: [
              {
                version: 'hver-1',
                offset: 0,
                rawLength: sampleBytes.byteLength,
                totalBytes: sampleBytes.byteLength,
                encoding: 'raw',
                encodedLength: sampleBytes.byteLength,
                blockDigest: sampleDigest,
                data: sampleB64,
              },
            ],
            nextOffset: null,
          },
          {
            index: 1,
            error: { code: 'handle_expired' },
          },
        ],
        nextIndex: null,
      });
      const diffReadRes = await diffReadPromise;
      expect(diffReadRes).toMatchObject({ status: 'ok', nextIndex: null });
      expect(observedMethods[3]?.params.acceptEncodings).toEqual(['raw', 'gzip']);

      const shortReadPromise = transport.diffRead({
        sessionId: 'sess-1',
        rootId: 'main',
        comparisonId: 'cmp_1',
        reads: [{ handle: 'dh:src/app.rs', offset: 0, length: 64 }],
      });
      await respondToLastRequest({
        status: 'ok',
        results: [
          {
            index: 0,
            blocks: [
              {
                version: 'hver-1',
                offset: 0,
                rawLength: sampleBytes.byteLength,
                totalBytes: 64,
                encoding: 'raw',
                encodedLength: sampleBytes.byteLength,
                blockDigest: sampleDigest,
                data: sampleB64,
              },
            ],
            nextOffset: sampleBytes.byteLength,
          },
        ],
        nextIndex: 0,
      });
      expect(await shortReadPromise).toMatchObject({ status: 'ok', nextIndex: 0 });

      expect(
        await transport.read({
          sessionId: 'sess-1',
          rootId: 'main',
          handle: 'fh:src/app.rs',
          offset: 0,
          length: 16,
          responseFormat: 'binary',
        } as unknown as Parameters<typeof transport.read>[0])
      ).toEqual({ status: 'error', code: 'invalid_request' });
      expect(
        await transport.diffRead({
          sessionId: 'sess-1',
          rootId: 'main',
          comparisonId: 'cmp_1',
          reads: [
            { handle: 'dh:a', offset: 0, length: 131_072 },
            { handle: 'dh:b', offset: 0, length: 131_073 },
          ],
        })
      ).toEqual({ status: 'error', code: 'invalid_request' });

      revoked = true;
      expect(
        await transport.diffRead({
          sessionId: 'sess-1',
          rootId: 'main',
          comparisonId: 'cmp_1',
          reads: [{ handle: 'dh:src/app.rs', offset: 0, length: 16 }],
        })
      ).toEqual({ status: 'error', code: 'permission_denied' });
    } finally {
      hooks.closeStream?.();
      client.stop();
      dispatcher.stop();
    }
  });
});
