import { AndroidEmulatorRemoteResponseSchema } from '@lody/shared';
import { getAndroidEmulatorViewerSecretContext } from '../src/rpc-secret';
import { IosSimulatorRemoteResponseSchema } from '@lody/shared';
import { remoteAutomationEncryptedResponseSchema } from '@lody/shared/automations';
import {
  createRpcSecretRecipient,
  getAutomationResponseSecretContext,
  getIosSimulatorViewerSecretContext,
  requireRpcSecretPeer,
} from '../src/rpc-secret';
import {} from '@lody/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { setXWingHpkeWasmEnabled } from '@lody/e2ee-core/internal';
import type {
  CodeCollabDiffReadContext,
  AgentConfigId,
  LocalProjectControlResponse,
  LocalProjectId,
  CodeCollabV2OpenCurrentDiffResponse,
  CodeCollabV2OpenTextOk,
  CodeCollabV2OpenTurnDiffResponse,
  CodeCollabV2RpcContentEnvelope,
  MachineAcpAuthenticateResponse,
  MachineAcpBinaryProgressMessage,
  MachineAcpCapabilitiesRefreshResponse,
  MachineId,
  MachinePingResponse,
  RpcSecretPublicKeyV2,
  SessionForkSpec,
  SessionForkResponse,
  SessionId,
  SessionPreviewCreateResponse,
  MachineStatusResponse,
  WorkspaceId,
} from '@lody/shared';
import { LoroStreamsTokenAuthError } from '@lody/shared';
import {
  createBotTriggersOwnerProofSigner,
  createEncryptedCodeCollabV2RpcResponseMeasurer,
  decryptCodeCollabV2RpcPayload,
  encryptCodeCollabV2RpcPayload,
  encryptRpcSecret,
  getMachineAcpAuthorizationCodeSecretContext,
  LoroStreamsGatewayError,
  LoroStreamsMachineRpcServer,
  LoroStreamsMachineRpcClient,
  LoroStreamsRpcHandlerError,
  verifyBotTriggersOwnerProof,
  type LoroJsonLiveBatchHandler,
  type LoroJsonStreamBatch,
  type LoroStreamsJsonStreamClient,
  type SessionHistoryRpcRejection,
  type SessionHistoryRpcRejectionStore,
} from '../src/index';

const previewProof = {
  runtimeNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  requestToken: 'synthetic-preview-proof',
};

const codexProvider = { cliType: 'builtin', agentType: 'codex' } as const;
const configId = 'config-1' as AgentConfigId;

const createSilentLogger = () => ({
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
});
const createHistoryRejectionStore = (): SessionHistoryRpcRejectionStore => {
  const rejections = new Map<string, SessionHistoryRpcRejection>();
  return {
    get: async (request) => rejections.get(request.id) ?? null,
    put: async (request, rejection) => {
      rejections.set(request.id, rejection);
      return rejection;
    },
  };
};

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
              const onAbort = () => reject(new Error('aborted'));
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

describe('LoroStreamsMachineRpcServer', () => {
  it.each([
    ['read', 'metadata'],
    ['subscribe', 'metadata'],
    ['write', 'metadata'],
    ['write', 'authorization'],
    ['write', 'claim'],
    ['write', 'proof'],
  ] as const)(
    'does not start history %s when its deadline expires during %s',
    async (kind, phase) => {
      const fake = createFakeStreamClient();
      let now = 1;
      let entered!: () => void;
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let ready!: () => void;
      const metadata = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const operations: string[] = [];
      const rejectionStore = createHistoryRejectionStore();
      const put = rejectionStore.put;
      rejectionStore.put = async (...args) => {
        const result = await put(...args);
        if (phase === 'claim') {
          entered();
          await metadata;
        }
        return result;
      };
      const server = new LoroStreamsMachineRpcServer({
        workspaceId: 'synthetic-workspace' as WorkspaceId,
        machineId: 'synthetic-machine' as MachineId,
        now: () => now,
        logger: createSilentLogger(),
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        historyRequestRejections: rejectionStore,
        resolveSessionHistoryOwnerSessionId: async (id) => {
          if (phase === 'metadata') {
            entered();
            await metadata;
          }
          return id;
        },
        authorizeSessionHistoryRead: async () => true,
        readSessionHistory: async ({ sessionId }) => {
          operations.push('read');
          return { type: 'session/history-read_response', sessionId, success: true, result: [] };
        },
        subscribeSessionHistory: async () => {
          operations.push('subscribe');
        },
        authorizeSessionHistoryWrite: async () => {
          if (phase === 'authorization' || phase === 'proof') {
            entered();
            await metadata;
          }
          return { expiresAt: phase === 'proof' ? 2 : Number.MAX_SAFE_INTEGER };
        },
        writeSessionHistory: async ({ sessionId, operation }) => {
          operations.push('write');
          return { type: 'session/history-write_response', sessionId, operation, success: true };
        },
      });
      try {
        await server.start();
        fake.pushBatch({
          messages: [
            {
              jsonrpc: '2.0',
              id: 'synthetic-expiring-request',
              rpcVersion: '1',
              workspaceId: 'synthetic-workspace',
              machineId: 'synthetic-machine',
              replyTo: 'synthetic-reply',
              method:
                kind === 'subscribe'
                  ? 'session/history-subscribe'
                  : kind === 'read'
                    ? 'session/history-read'
                    : 'session/history-write',
              sentAt: 1,
              expiresAt: phase === 'proof' ? 30_001 : 2,
              params: await encryptCodeCollabV2RpcPayload(
                'synthetic-session',
                kind === 'read'
                  ? { sessionId: 'synthetic-session', query: { kind: 'count' } }
                  : kind === 'subscribe'
                    ? {
                        sessionId: 'synthetic-session',
                        readProof: 'synthetic-proof',
                        subscription: {
                          action: 'open',
                          id: crypto.randomUUID(),
                          checkpoint: 'synthetic-checkpoint',
                        },
                      }
                    : { sessionId: 'synthetic-session', operation: 'append', payload: {} }
              ),
            },
          ],
          nextOffset: '1',
          upToDate: true,
        });
        await checking;
        now = 2;
        ready();
        await Promise.all(
          (server as unknown as { inFlightRequests: Set<Promise<void>> }).inFlightRequests
        );
        expect(operations).toEqual([]);
        if (phase === 'proof')
          expect(fake.appended[0]?.value).toMatchObject({
            error: { code: 'session_history_write_denied' },
          });
        else expect(fake.appended).toEqual([]);
      } finally {
        ready();
        server.stop();
      }
    }
  );

  it.each(['missing', 'lookup', 'save'] as const)(
    'fails closed when history refusal persistence is %s',
    async (phase) => {
      const fake = createFakeStreamClient();
      const stored: string[] = [];
      const rejectionStore = createHistoryRejectionStore();
      if (phase === 'lookup')
        rejectionStore.get = async () => {
          throw new Error('synthetic-private-driver-detail');
        };
      if (phase === 'save')
        rejectionStore.put = async () => {
          throw new Error('synthetic-private-driver-detail');
        };
      const server = new LoroStreamsMachineRpcServer({
        workspaceId: 'synthetic-workspace' as WorkspaceId,
        machineId: 'synthetic-machine' as MachineId,
        now: () => 1,
        logger: createSilentLogger(),
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        ...(phase === 'missing' ? {} : { historyRequestRejections: rejectionStore }),
        resolveSessionHistoryOwnerSessionId: async () => {
          throw new LoroStreamsRpcHandlerError(
            'session_metadata_pending',
            'Metadata is pending; history was not started.'
          );
        },
        authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
        writeSessionHistory: async ({ sessionId, operation }) => {
          stored.push(sessionId);
          return { type: 'session/history-write_response', sessionId, operation, success: true };
        },
      });
      try {
        await server.start();
        fake.pushBatch({
          messages: [
            {
              jsonrpc: '2.0',
              id: 'synthetic-refusal-failure',
              rpcVersion: '1',
              workspaceId: 'synthetic-workspace',
              machineId: 'synthetic-machine',
              replyTo: 'synthetic-reply',
              method: 'session/history-write',
              sentAt: 1,
              expiresAt: 30_001,
              params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
                sessionId: 'synthetic-session',
                operation: 'append',
                payload: {},
              }),
            },
          ],
          nextOffset: '1',
          upToDate: true,
        });
        await fake.waitForAppendedCount(1);
        expect(stored).toEqual([]);
        expect(fake.appended[0]?.value).toMatchObject({
          error: { code: 'session_history_request_state_unavailable' },
        });
        const reply = fake.appended[0];
        if (!reply) throw new Error('Missing history RPC refusal response');
        const message = (reply.value as { error: { message: string } }).error.message;
        expect(message).not.toContain('synthetic-private-driver-detail');
        expect(message).not.toContain('history was not started');
      } finally {
        server.stop();
      }
    }
  );

  it('joins identical concurrent history requests and rejects request ID reuse before history', async () => {
    const fake = createFakeStreamClient();
    const stored: string[] = [];
    let entered!: () => void;
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let ready!: () => void;
    const metadata = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const server = new LoroStreamsMachineRpcServer({
      workspaceId: 'synthetic-workspace' as WorkspaceId,
      machineId: 'synthetic-machine' as MachineId,
      now: () => 1,
      logger: createSilentLogger(),
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      historyRequestRejections: createHistoryRejectionStore(),
      resolveSessionHistoryOwnerSessionId: async (id) => {
        entered();
        await metadata;
        return id;
      },
      authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
      writeSessionHistory: async ({ sessionId, operation }) => {
        stored.push(sessionId);
        return { type: 'session/history-write_response', sessionId, operation, success: true };
      },
    });
    const request = {
      jsonrpc: '2.0',
      id: 'synthetic-concurrent-request',
      rpcVersion: '1',
      workspaceId: 'synthetic-workspace',
      machineId: 'synthetic-machine',
      replyTo: 'synthetic-reply',
      method: 'session/history-write',
      sentAt: 1,
      expiresAt: 30_001,
      params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
        sessionId: 'synthetic-session',
        operation: 'append',
        payload: {},
      }),
    };
    try {
      await server.start();
      fake.pushBatch({
        messages: [request, request, { ...request, replyTo: 'different-client' }],
        nextOffset: '3',
        upToDate: true,
      });
      await checking;
      await fake.waitForAppendedCount(1);
      expect(stored).toEqual([]);
      expect(fake.appended[0]?.value).toMatchObject({
        error: { code: 'rpc_request_identity_mismatch' },
      });
      ready();
      await fake.waitForAppendedCount(2);
      await Promise.all(
        (server as unknown as { inFlightRequests: Set<Promise<void>> }).inFlightRequests
      );
      expect(stored).toEqual(['synthetic-session']);
      expect(fake.appended.map(({ streamId }) => streamId)).toEqual([
        'different-client',
        'synthetic-reply',
      ]);
    } finally {
      ready();
      server.stop();
    }
  });

  it('keeps a history precondition refusal terminal when an unexpired request is replayed after restart', async () => {
    const machineId = 'synthetic-wsl' as MachineId;
    const sessionId = 'synthetic-session' as SessionId;
    const workspaceId = 'synthetic-workspace' as WorkspaceId;
    const request = {
      jsonrpc: '2.0',
      id: 'synthetic-refused-request',
      rpcVersion: '1',
      workspaceId,
      machineId,
      replyTo: 'synthetic-reply',
      method: 'session/history-write',
      sentAt: 1,
      expiresAt: 30_001,
      params: await encryptCodeCollabV2RpcPayload(sessionId, {
        sessionId,
        operation: 'append',
        payload: { entry: { id: 'synthetic-turn' } },
      }),
    };
    let ready = false;
    const stored: string[] = [];
    const historyRequestRejections = createHistoryRejectionStore();
    const createServer = (fake: ReturnType<typeof createFakeStreamClient>) =>
      new LoroStreamsMachineRpcServer({
        workspaceId,
        machineId,
        now: () => 1,
        logger: createSilentLogger(),
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        ...{ historyRequestRejections },
        resolveSessionHistoryOwnerSessionId: async () => {
          if (!ready)
            throw new LoroStreamsRpcHandlerError(
              'session_metadata_pending',
              'Metadata is pending; history was not started.'
            );
          return sessionId;
        },
        authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
        writeSessionHistory: async ({ sessionId: id, operation }) => {
          stored.push(id);
          return {
            type: 'session/history-write_response',
            sessionId: id,
            operation,
            success: true,
            historyRevision: 1,
            historyCount: 1,
            historyChange: null,
          };
        },
      });
    const firstTransport = createFakeStreamClient();
    const first = createServer(firstTransport);
    const secondTransport = createFakeStreamClient();
    const second = createServer(secondTransport);
    try {
      await first.start();
      firstTransport.pushBatch({ messages: [request], nextOffset: '1', upToDate: true });
      await firstTransport.waitForAppendedCount(1);
      expect(stored).toEqual([]);
      expect(firstTransport.appended[0]?.value).toMatchObject({
        id: request.id,
        error: { code: 'session_metadata_pending' },
      });
      first.stop();
      ready = true;
      await second.start();
      secondTransport.pushBatch({ messages: [request], nextOffset: '1', upToDate: true });
      await secondTransport.waitForAppendedCount(1);
      expect(stored).toEqual([]);
      expect(secondTransport.appended[0]?.value).toMatchObject({
        id: request.id,
        error: { code: 'session_metadata_pending' },
      });
      secondTransport.pushBatch({
        messages: [{ ...request, id: 'synthetic-fresh-request' }],
        nextOffset: '2',
        upToDate: true,
      });
      await secondTransport.waitForAppendedCount(2);
      expect(stored).toEqual([sessionId]);
      expect(secondTransport.appended[1]?.value).toMatchObject({
        id: 'synthetic-fresh-request',
        result: expect.any(Object),
      });
    } finally {
      first.stop();
      second.stop();
    }
  });

  it('cancels a pending history owner check on stop before any history operation starts', async () => {
    const fake = createFakeStreamClient();
    let entered!: () => void;
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let released!: () => void;
    const release = new Promise<void>((resolve) => {
      released = resolve;
    });
    const stored: string[] = [];
    const server = new LoroStreamsMachineRpcServer({
      workspaceId: 'synthetic-workspace' as WorkspaceId,
      machineId: 'synthetic-wsl' as MachineId,
      now: () => 1,
      logger: createSilentLogger(),
      streamClient: fake.streamClient,
      historyRequestRejections: createHistoryRejectionStore(),
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveSessionHistoryOwnerSessionId: (_id, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('Owner wait cancelled'));
              released();
            },
            { once: true }
          );
          entered();
        }),
      authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
      writeSessionHistory: async ({ sessionId, operation }) => {
        stored.push(sessionId);
        return {
          type: 'session/history-write_response',
          sessionId,
          operation,
          success: true,
          historyRevision: 1,
          historyCount: 1,
          historyChange: null,
        };
      },
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'synthetic-stop-request',
          rpcVersion: '1',
          workspaceId: 'synthetic-workspace',
          machineId: 'synthetic-wsl',
          replyTo: 'synthetic-reply',
          method: 'session/history-write',
          sentAt: 1,
          expiresAt: 30_001,
          params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
            sessionId: 'synthetic-session',
            operation: 'append',
            payload: {},
          }),
        },
      ],
      nextOffset: '1',
      upToDate: true,
    });
    await server.start();
    try {
      await checking;
      server.stop();
      await release;
      const pending = server as unknown as { inFlightRequests: Set<Promise<void>> };
      await Promise.all(pending.inFlightRequests);
      expect(stored).toEqual([]);
      expect(fake.appended).toEqual([]);
    } finally {
      server.stop();
    }
  });

  it('retains metadata rejection codes and request correlation without changing the encrypted history wire result', async () => {
    const requests = createFakeStreamClient();
    const responses = createFakeStreamClient();
    const forward =
      (destination: ReturnType<typeof createFakeStreamClient>) =>
      async (_id: string, value: unknown) => {
        destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
        return '1';
      };
    const machineId = 'synthetic-wsl' as MachineId;
    const sessionId = 'synthetic-session' as SessionId;
    const records: string[] = [];
    const wireReplies: unknown[] = [];
    const logs: string[] = [];
    let ready = false;
    const server = new LoroStreamsMachineRpcServer({
      workspaceId: 'synthetic-workspace' as WorkspaceId,
      machineId,
      logger: {
        ...createSilentLogger(),
        warn: (message) => {
          logs.push(message);
        },
      },
      streamClient: {
        ...requests.streamClient,
        appendJson: async (id, value) => {
          wireReplies.push(value);
          return forward(responses)(id, value);
        },
      },
      historyRequestRejections: createHistoryRejectionStore(),
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveSessionHistoryOwnerSessionId: async (id) => {
        if (!ready)
          throw new LoroStreamsRpcHandlerError(
            'session_metadata_pending',
            'Session metadata is pending.',
            { sessionId: id, machineId, observedMachineId: 'unknown' }
          );
        return id;
      },
      authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
      writeSessionHistory: async ({ sessionId: targetSessionId, operation }) => {
        records.push(targetSessionId);
        return {
          type: 'session/history-write_response',
          sessionId: targetSessionId,
          operation,
          success: true,
          historyRevision: 1,
          historyCount: 1,
          historyChange: null,
        };
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'synthetic-workspace',
      machineId,
      streamClient: { ...responses.streamClient, appendJson: forward(requests) },
    });
    await server.start();
    try {
      const rejected = await client.requestSessionHistoryWrite({
        sessionId,
        operation: 'append',
        payload: {},
      });
      expect(rejected).toMatchObject({
        success: false,
        rpcFailure: {
          source: 'remote',
          code: 'session_metadata_pending',
          machineId,
          requestId: expect.any(String),
        },
      });
      expect(records).toEqual([]);
      const evidence = logs
        .map((message) => message.slice(message.indexOf('{')))
        .map((value) => JSON.parse(value));
      expect(evidence).toContainEqual({
        rpcRequestId: rejected?.rpcFailure?.requestId,
        method: 'session/history-write',
        code: 'session_metadata_pending',
        sessionId,
        machineId,
        observedMachineId: 'unknown',
      });
      ready = true;
      const accepted = await client.requestSessionHistoryWrite({
        sessionId,
        operation: 'append',
        payload: {},
      });
      expect(accepted).toEqual({
        type: 'session/history-write_response',
        sessionId,
        operation: 'append',
        success: true,
        historyRevision: 1,
        historyCount: 1,
        historyChange: null,
      });
      expect(records).toEqual([sessionId]);
      const wire = wireReplies.at(-1) as { result: CodeCollabV2RpcContentEnvelope };
      expect(await decryptCodeCollabV2RpcPayload(wire.result, sessionId)).toEqual(accepted);
    } finally {
      client.stop();
      server.stop();
    }
  });

  it.each(['available', 'unavailable', 'invalid nonce'] as const)(
    'isolates the %s preview handshake from the legacy machine status response',
    async (scenario) => {
      const requests = createFakeStreamClient();
      const responses = createFakeStreamClient();
      const forward =
        (destination: ReturnType<typeof createFakeStreamClient>) =>
        async (_streamId: string, value: unknown) => {
          destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
          return '1';
        };
      const machineId = 'machine-1' as MachineId;
      const status: MachineStatusResponse = {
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
      };
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId,
        streamClient: { ...requests.streamClient, appendJson: forward(responses) },
        getMachineStatus: async () => status,
        getPreviewControl:
          scenario === 'unavailable'
            ? undefined
            : async () => {
                return {
                  type: 'machine/preview-control_response',
                  machineId,
                  success: true,
                  runtimeNonce:
                    scenario === 'invalid nonce' ? 'invalid' : previewProof.runtimeNonce,
                };
              },
        refreshMachineAcpCapabilities: vi.fn(),
        getSessionPreviewStatus: async (params) => {
          expect(params.proof).toEqual(previewProof);
          expect(params.renewEndpointId).toBe('expired-endpoint');
          return {
            type: 'session/preview-status_response',
            sessionId: params.sessionId,
            success: true,
            connection: {
              status: 'closed',
              endpointId: params.renewEndpointId,
              closedReason: 'idle_timeout',
            },
          };
        },
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId: 'workspace-1',
        machineId,
        streamClient: { ...responses.streamClient, appendJson: forward(requests) },
      });
      await server.start();
      try {
        const result = await client.requestPreviewControl();
        if (scenario === 'available') {
          expect(result).toEqual({
            type: 'machine/preview-control_response',
            machineId,
            success: true,
            runtimeNonce: previewProof.runtimeNonce,
          });
          await expect(
            client.requestSessionPreviewStatus({
              proof: previewProof,
              sessionId: 'session-1',
              requestedByUserId: 'user-1',
              renewEndpointId: 'expired-endpoint',
            })
          ).resolves.toEqual({
            type: 'session/preview-status_response',
            sessionId: 'session-1',
            success: true,
            connection: {
              status: 'closed',
              endpointId: 'expired-endpoint',
              closedReason: 'idle_timeout',
            },
          });
        } else {
          expect(result).toEqual({
            type: 'machine/preview-control_response',
            machineId,
            success: false,
            error: expect.stringContaining(
              scenario === 'unavailable' ? 'method_unavailable' : 'invalid_result'
            ),
          });
        }
        // The strict status parser and exact payload stay compatible with older clients,
        // even when Preview is supported or its handler fails.
        await expect(client.requestMachineStatus()).resolves.toEqual(status);
      } finally {
        client.stop();
        server.stop();
      }
    }
  );

  it('routes scoped automation control through the owner envelope and rejects a different owner', async () => {
    const requests = createFakeStreamClient();
    const responses = createFakeStreamClient();
    const wire: unknown[] = [];
    const forward =
      (destination: ReturnType<typeof createFakeStreamClient>) =>
      async (_streamId: string, value: unknown) => {
        wire.push(value);
        destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
        return '1';
      };
    const machineId = 'machine-1' as MachineId;
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId,
      streamClient: { ...requests.streamClient, appendJson: forward(responses) },
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveSessionHistoryOwnerSessionId: async (id) => id,
      getAutomationControl: async () => ({
        type: 'machine/automation-control_response',
        machineId,
        success: true,
        runtimeNonce: previewProof.runtimeNonce,
      }),
      controlAutomation: async (params) => ({
        type: 'session/automation-control_response',
        sessionId: params.sessionId,
        success: true,
        result: { type: 'settings', settings: { recoverCapacity: true } },
      }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: 'workspace-1',
      machineId,
      streamClient: { ...responses.streamClient, appendJson: forward(requests) },
    });
    await server.start();
    try {
      expect(await client.requestAutomationControlHandshake()).toMatchObject({
        success: true,
        runtimeNonce: previewProof.runtimeNonce,
      });
      const request = {
        sessionId: 'session-1',
        ownerSessionId: 'session-1',
        requesterUserId: 'user-1',
        operation: { type: 'settings' as const },
        proof: previewProof,
        responseRecipient: await createRpcSecretRecipient(),
      };
      expect(await client.requestSessionAutomationControl(request)).toEqual({
        type: 'session/automation-control_response',
        sessionId: 'session-1',
        success: true,
        result: { type: 'settings', settings: { recoverCapacity: true } },
      });
      const reply = wire.at(-1) as { result: CodeCollabV2RpcContentEnvelope };
      const protectedResult = remoteAutomationEncryptedResponseSchema.parse(
        await decryptCodeCollabV2RpcPayload(reply.result, request.sessionId)
      );
      const context = getAutomationResponseSecretContext({
        workspaceId: 'workspace-1',
        machineId,
        sessionId: request.sessionId,
        requestId: request.proof.requestId,
      });
      expect(
        JSON.parse(await request.responseRecipient.decrypt(protectedResult.payload, context))
      ).toMatchObject({
        result: { type: 'settings', settings: { recoverCapacity: true } },
      });
      const otherRecipient = await createRpcSecretRecipient();
      await expect(otherRecipient.decrypt(protectedResult.payload, context)).rejects.toThrow();
      expect(JSON.stringify(wire)).not.toContain('synthetic-preview-proof');
      expect(
        await client.requestSessionAutomationControl({
          ...request,
          ownerSessionId: 'other-session',
        })
      ).toMatchObject({ success: false });
    } finally {
      client.stop();
      server.stop();
    }
  });

  it.each([
    ['session/preview-create', false],
    ['session/preview-status', false],
    ['session/preview-revoke', false],
    ['ios-simulator/control', true],
  ] as const)(
    'rejects malformed proof (and missing proof when required) without dispatching %s or logging its secret',
    async (method, requiresProof) => {
      const fake = createFakeStreamClient();
      const expectedWarnings = requiresProof ? 2 : 1;
      let signalLogged = () => {};
      const logged = new Promise<void>((resolve) => {
        signalLogged = resolve;
      });
      const warnings: string[] = [];
      const handler = vi.fn();
      const server = new LoroStreamsMachineRpcServer({
        logger: {
          ...createSilentLogger(),
          warn: (message) => {
            warnings.push(message);
            if (warnings.length === expectedWarnings) signalLogged();
          },
        },
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        createSessionPreview: handler,
        getSessionPreviewStatus: handler,
        revokeSessionPreview: handler,
        controlIosSimulator: handler,
      });
      const target = { protocol: 'http', host: '127.0.0.1', port: 5173 };
      const invalidProofs = requiresProof
        ? [undefined, { ...previewProof, requestId: 'invalid' }]
        : [{ ...previewProof, requestId: 'invalid' }];
      fake.pushBatch({
        messages: invalidProofs.map((proof) => ({
          jsonrpc: '2.0',
          id: 'invalid-preview',
          method,
          rpcVersion: '1',
          workspaceId: 'workspace-1',
          machineId: 'machine-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            sessionId: 'session-1',
            requestedByUserId: 'user-1',
            proof,
            ...(method === 'ios-simulator/control' ? { command: { action: 'list' } } : {}),
            ...(method === 'session/preview-create'
              ? {
                  target,
                  approval: {
                    source: 'browser_address',
                    targetClass: 'loopback',
                    target,
                    confirmedByUserId: 'user-1',
                    confirmedAt: 1000,
                  },
                }
              : {}),
          },
        })),
        nextOffset: '1',
        upToDate: true,
      });
      await server.start();
      try {
        await logged;
        expect(handler).not.toHaveBeenCalled();
        expect(fake.appended).toEqual([]);
        expect(warnings.join(' ')).toContain('[REDACTED PREVIEW CONTROL]');
        expect(warnings.join(' ')).not.toContain(previewProof.requestToken);
      } finally {
        server.stop();
      }
    }
  );

  it.each(['session/preview-create', 'session/preview-status', 'session/preview-revoke'] as const)(
    'dispatches direct %s without a preview control proof',
    async (method) => {
      const fake = createFakeStreamClient();
      const target = { protocol: 'http', host: '127.0.0.1', port: 5173 };
      const handler = vi.fn(async () => ({
        type: `${method}_response`,
        sessionId: 'session-1',
        success: true,
      }));
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        createSessionPreview: handler as never,
        getSessionPreviewStatus: handler as never,
        revokeSessionPreview: handler as never,
      });
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: `direct-${method}`,
            method,
            rpcVersion: '1',
            workspaceId: 'workspace-1',
            machineId: 'machine-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: Date.now(),
            expiresAt: Date.now() + 5000,
            params: {
              sessionId: 'session-1',
              requestedByUserId: 'user-1',
              ...(method === 'session/preview-create'
                ? {
                    target,
                    approval: {
                      source: 'browser_address',
                      targetClass: 'loopback',
                      target,
                      confirmedByUserId: 'user-1',
                      confirmedAt: 1000,
                    },
                  }
                : {}),
            },
          },
        ],
        nextOffset: '1',
        upToDate: true,
      });
      await server.start();
      try {
        await vi.waitFor(() => {
          expect(handler).toHaveBeenCalledTimes(1);
          expect(fake.appended).toHaveLength(1);
        });
      } finally {
        server.stop();
      }
    }
  );

  it('returns Pi discovery from the saved config through the machine RPC', async () => {
    const fake = createFakeStreamClient();
    const result = {
      success: true as const,
      discovery: { version: 1 as const, agentDir: '/fixture/pi', extensions: [], warnings: [] },
    };
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      listMachinePiExtensions: async ({ configId: selectedConfigId }) =>
        selectedConfigId === 'pi-config' ? result : { success: false, error: 'Wrong provider' },
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'pi-scan',
          method: 'machine/pi-extensions',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
          params: { configId: 'pi-config' },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });
    await server.start();
    try {
      await fake.waitForAppendedCount(1);
      expect(fake.appended[0]?.value).toMatchObject({
        id: 'pi-scan',
        method: 'machine/pi-extensions',
        result,
      });
    } finally {
      server.stop();
    }
  });
  it('forwards the reporter client log of a bug report to the daemon', async () => {
    const fake = createFakeStreamClient();
    const clientLog = {
      encoding: 'gzip-base64' as const,
      data: 'H4sIAAAAAAAAA8vJLC4BAQAA//8DAOKaL3oEAAAA',
      rawBytes: 4,
      compressedBytes: 28,
    };
    const submitBugReport = vi.fn(async () => ({
      type: 'machine/bug-report_response' as const,
      machineId: 'machine-1' as MachineId,
      success: true,
      bugReportId: 'bug-1',
    }));
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      submitBugReport,
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'bug-report',
          method: 'machine/bug-report',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
          params: {
            description: 'diff sheet reloads the app',
            reporterUserId: 'owner',
            requestToken: 'proof',
            clientLog,
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });
    await server.start();
    try {
      await fake.waitForAppendedCount(1);
      expect(fake.appended[0]?.value).toMatchObject({
        id: 'bug-report',
        result: { success: true, bugReportId: 'bug-1' },
      });
      expect(submitBugReport).toHaveBeenCalledWith(expect.objectContaining({ clientLog }));
    } finally {
      server.stop();
    }
  });

  it('redacts invalid authorization-code requests from warning logs', async () => {
    const fake = createFakeStreamClient();
    const logger = {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const server = new LoroStreamsMachineRpcServer({
      logger,
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'invalid-auth-code',
          method: 'machine/acp-authenticate',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            requestId: 'auth-code-ack',
            action: 'start',
            authorizationCode: 'secret-browser-code',
            authenticationInput: 'secret-form-input',
            authorizationCodeEnvelope: { ciphertext: 'secret-code-ciphertext' },
            authenticationInputEnvelope: { ciphertext: 'secret-form-ciphertext' },
            env: { PROVIDER_TOKEN: 'secret-provider-token' },
            cliType: 'builtin',
            agentType: 'claude',
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledOnce());
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"authorizationCode":"[REDACTED]"');
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"authenticationInput":"[REDACTED]"');
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"authorizationCodeEnvelope":"[REDACTED]"');
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"authenticationInputEnvelope":"[REDACTED]"');
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"env":"[REDACTED]"');
    expect(logger.warn.mock.calls[0]?.[0]).not.toContain('secret-browser-code');
    expect(logger.warn.mock.calls[0]?.[0]).not.toContain('secret-form-input');
    expect(logger.warn.mock.calls[0]?.[0]).not.toContain('secret-code-ciphertext');
    expect(logger.warn.mock.calls[0]?.[0]).not.toContain('secret-form-ciphertext');
    expect(logger.warn.mock.calls[0]?.[0]).not.toContain('secret-provider-token');
    server.stop();
  });

  it('dispatches session terminate on the control lane', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const terminateSession = vi.fn(async ({ sessionId }: { sessionId: SessionId }) => ({
      type: 'session/terminate_response' as const,
      sessionId,
      success: true,
    }));
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      terminateSession,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'terminate-1',
          method: 'session/terminate',
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5_000,
          params: { sessionId: 'session-1' },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));
    expect(terminateSession).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        id: 'terminate-1',
        method: 'session/terminate',
        result: {
          type: 'session/terminate_response',
          sessionId: 'session-1',
          success: true,
        },
      })
    );
    server.stop();
  });

  it('forwards side-panel placement when dispatching a session fork', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const forkSession = vi.fn(async (args: SessionForkSpec): Promise<SessionForkResponse> => ({
      type: 'session/fork_response',
      sourceSessionId: args.sourceSessionId,
      targetSessionId: args.targetSessionId,
      success: true,
      partial: false,
      warnings: [],
    }));
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      forkSession,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'fork-side-1',
          method: 'session/fork',
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5_000,
          params: {
            sourceSessionId: 'source-session',
            sourceTurnId: 'assistant-turn',
            targetSessionId: 'side-session',
            requestedByUserId: 'user-1',
            targetPlacement: 'side-panel',
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));
    expect(forkSession).toHaveBeenCalledWith({
      sourceSessionId: 'source-session',
      sourceTurnId: 'assistant-turn',
      targetSessionId: 'side-session',
      requestedByUserId: 'user-1',
      targetPlacement: 'side-panel',
    });
    server.stop();
  });

  it('aborts in-flight session/generate-title work when the RPC server stops', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    let observedSignal: AbortSignal | undefined;
    let startedResolve: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      generateSessionTitle: async (args, options) => {
        observedSignal = options?.signal;
        startedResolve();
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          type: 'session/generate-title_response' as const,
          sessionId: args.sessionId,
          success: false as const,
          error: { code: 'CANCELLED' as const, message: 'Cancelled' },
        };
      },
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'gen-title-stop',
          method: 'session/generate-title',
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 30_000,
          params: {
            sessionId: 'session-1',
            requestedByUserId: 'user-1',
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await started;
    expect(observedSignal?.aborted).toBe(false);
    server.stop();
    expect(observedSignal?.aborted).toBe(true);
  });

  it('decrypts auth code input on the target machine without waiting for the active login', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    let releaseStart: () => void = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let resolveSubmittedCode: (code: string | undefined) => void = () => {};
    const submittedCode = new Promise<string | undefined>((resolve) => {
      resolveSubmittedCode = resolve;
    });
    const authenticateMachineAcp = vi.fn(async (args): Promise<MachineAcpAuthenticateResponse> => {
      if (args.action === 'start') {
        args.onProgress?.({
          type: 'machine/acp-authentication-progress',
          machineId,
          requestId: 'auth-claude',
          agentType: 'claude',
          status: 'authorization',
          authorizationUrl: 'https://claude.ai/oauth/authorize',
          acceptsAuthorizationCode: true,
        });
        await startGate;
        return {
          type: 'machine/acp-authenticate_response',
          machineId,
          requestId: 'auth-claude',
          agentType: 'claude',
          success: true,
          disposition: 'authenticated',
        };
      }
      resolveSubmittedCode(args.authorizationCode);
      return {
        type: 'machine/acp-authenticate_response',
        machineId,
        requestId: 'auth-code-ack',
        agentType: 'claude',
        success: true,
        disposition: 'input-accepted',
      };
    });
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      maxConcurrentRequests: 1,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      authenticateMachineAcp,
    });
    const base = {
      jsonrpc: '2.0' as const,
      rpcVersion: '1',
      machineId,
      workspaceId,
      replyTo: 'workspace-1:rpc:res:machine-1',
      sentAt: Date.now(),
      expiresAt: Date.now() + 5000,
    };

    fake.pushBatch({
      messages: [
        {
          ...base,
          id: 'auth-start',
          method: 'machine/acp-authenticate',
          params: {
            requestId: 'auth-claude',
            action: 'start',
            configId,
            rpcSecretVersion: 2,
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await fake.waitForAppendedCount(1);
    const authorizationProgress = (
      fake.appended[0]!.value as {
        result: {
          authorizationCodePublicKey: RpcSecretPublicKeyV2;
          authenticationInputPublicKey?: RpcSecretPublicKeyV2;
        };
      }
    ).result;
    const publicKey = authorizationProgress.authorizationCodePublicKey;
    // Preserve the old built-in OAuth progress shape for strict older clients.
    // The generic key is advertised only by the new interactive protocol flows.
    expect(authorizationProgress.authenticationInputPublicKey).toBeUndefined();
    const authorizationCodeEnvelope = await encryptRpcSecret(
      publicKey,
      'browser-returned-code',
      getMachineAcpAuthorizationCodeSecretContext({
        workspaceId,
        machineId,
        authenticationRequestId: 'auth-claude',
      })
    );
    fake.pushBatch({
      messages: [
        {
          ...base,
          id: 'auth-code',
          method: 'machine/acp-authenticate',
          params: {
            requestId: 'auth-code-ack',
            action: 'submit-code',
            authenticationRequestId: 'auth-claude',
            authorizationCodeEnvelope,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await expect(submittedCode).resolves.toBe('browser-returned-code');
    await fake.waitForAppendedCount(2);
    expect((fake.appended[1]!.value as { id?: string }).id).toBe('auth-code');

    releaseStart();
    await fake.waitForAppendedCount(3);
    server.stop();
  });

  it('carries only the persisted config reference when starting authentication', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const authenticateMachineAcp = vi.fn(async (args): Promise<MachineAcpAuthenticateResponse> => ({
      type: 'machine/acp-authenticate_response',
      machineId,
      requestId: args.requestId,
      agentType: 'antigravity-acp',
      success: true,
      disposition: 'authenticated',
    }));
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      maxConcurrentRequests: 1,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      authenticateMachineAcp,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0' as const,
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          id: 'auth-pick',
          method: 'machine/acp-authenticate',
          params: {
            requestId: 'auth-antigravity',
            action: 'start',
            configId,
            rpcSecretVersion: 2,
          },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await fake.waitForAppendedCount(1);
    expect(authenticateMachineAcp).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'auth-antigravity', action: 'start', configId })
    );
    server.stop();
  });

  it('dispatches requests concurrently so a slow handler does not block others', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();

    // Reassigned synchronously by the Promise executor below; the no-op default
    // keeps the type non-null so the release call site stays simple.
    let releaseStatus: () => void = () => {};
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let statusStarted = false;

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: async (): Promise<MachineStatusResponse> => {
        statusStarted = true;
        // Block until released. With sequential processing this would also stall the
        // ping queued behind it; with concurrent dispatch the ping must still reply.
        await statusGate;
        return {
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
        };
      },
      refreshMachineAcpCapabilities: vi.fn(),
      pingMachine: async ({ requestId }): Promise<MachinePingResponse> => ({
        type: 'machine/ping_response',
        machineId,
        requestId,
        success: true,
        message: 'pong',
      }),
    });

    const base = {
      jsonrpc: '2.0' as const,
      rpcVersion: '1',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      replyTo: 'workspace-1:rpc:res:machine-1',
      sentAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };

    fake.pushBatch({
      messages: [
        { ...base, id: 'req-status', method: 'machine/status', params: {} },
        { ...base, id: 'req-ping', method: 'machine/ping', params: { requestId: 'ping-1' } },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    const appendedIds = (): string[] =>
      fake.appended.map((entry) => (entry.value as { id: string }).id);

    // The fast ping reply lands while the slow status handler is still blocked.
    await vi.waitFor(() => {
      expect(appendedIds()).toContain('req-ping');
    });
    expect(statusStarted).toBe(true);
    expect(appendedIds()).not.toContain('req-status');

    releaseStatus();

    await vi.waitFor(() => {
      expect(appendedIds()).toContain('req-status');
    });

    server.stop();
  });

  it('handles machine status RPC requests and appends a success response', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const getMachineStatus = vi.fn(async (): Promise<MachineStatusResponse> => ({
      type: 'machine/status_response' as const,
      machineId,
      success: true,
      resources: {
        totalMemoryGB: 16,
        usedMemoryGB: 8,
        freeMemoryGB: 8,
        totalCpus: 8,
        cpuUsagePercent: 25,
      },
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus,
      refreshMachineAcpCapabilities: vi.fn(),
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {},
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(getMachineStatus).toHaveBeenCalledTimes(1);
    expect(fake.appended[0]?.streamId).toBe('workspace-1:rpc:res:machine-1');
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'machine/status',
        result: expect.objectContaining({
          type: 'machine/status_response',
          success: true,
        }),
      })
    );

    server.stop();
  });

  it('dispatches live session status requests', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const getSessionLiveStatus = vi.fn(async ({ sessionId }: { sessionId: SessionId }) => ({
      type: 'session/live-status_response' as const,
      machineId,
      sessionId,
      success: true as const,
      state: 'running' as const,
      observedAtMs: 123,
    }));
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      getSessionLiveStatus,
    });
    const base = {
      jsonrpc: '2.0' as const,
      rpcVersion: '1',
      machineId,
      workspaceId,
      replyTo: 'workspace-1:rpc:res:client-1',
      sentAt: Date.now(),
      expiresAt: Date.now() + 5000,
    };
    fake.pushBatch({
      messages: [
        {
          ...base,
          id: 'live-1',
          method: 'session/live-status',
          params: { sessionId: 'session-1' },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();
    await vi.waitFor(() => expect(fake.appended).toHaveLength(1));

    expect(getSessionLiveStatus).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(fake.appended.map((entry) => entry.value)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'live-1',
          result: expect.objectContaining({ state: 'running' }),
        }),
      ])
    );

    server.stop();
  });

  it('appends responses to workspace-level replyTo streams for new clients', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const getMachineStatus = vi.fn(async (): Promise<MachineStatusResponse> => ({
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
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus,
      refreshMachineAcpCapabilities: vi.fn(),
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'machine/status',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:client-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {},
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(fake.appended[0]?.streamId).toBe('workspace-1:rpc:res:client-1');
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'machine/status',
        result: expect.objectContaining({
          type: 'machine/status_response',
          success: true,
        }),
      })
    );

    server.stop();
  });

  it('handles machine ping RPC requests and appends pong', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const pingMachine = vi.fn(
      async ({ requestId }: { requestId: string }): Promise<MachinePingResponse> => ({
        type: 'machine/ping_response',
        machineId,
        requestId,
        success: true,
        message: 'pong',
      })
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      pingMachine,
      refreshMachineAcpCapabilities: vi.fn(),
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'machine/ping',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: { requestId: 'ping-1' },
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(pingMachine).toHaveBeenCalledWith({ requestId: 'ping-1' });
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        id: 'req-1',
        method: 'machine/ping',
        result: {
          type: 'machine/ping_response',
          machineId: 'machine-1',
          requestId: 'ping-1',
          success: true,
          message: 'pong',
        },
      })
    );

    server.stop();
  });

  it.each([undefined, 'retired-machine'])(
    'handles restart or identity restore %s before firing the lifecycle hook',
    async (restoreMachineId) => {
      const workspaceId = 'workspace-1' as WorkspaceId;
      const machineId = 'machine-1' as MachineId;
      const fake = createFakeStreamClient();
      const appendedAtHook: unknown[] = [];
      let resolveSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      let restoredIdentity: string | undefined;
      const onMachineLifecycleResponseSettled = () => {
        appendedAtHook.push(...fake.appended.map((entry) => entry.value));
        resolveSettled();
      };
      const restartMachine = async (request: { restoreMachineId?: string }) => {
        restoredIdentity = request.restoreMachineId;
        return {
          type: 'machine/restart_response' as const,
          machineId,
          requestId: 'restart-1',
          success: true,
          accepted: true,
          disposition: 'accepted' as const,
        };
      };

      const server = new LoroStreamsMachineRpcServer({
        now: () => 1000,
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        restartMachine,
        onMachineLifecycleResponseSettled,
      });

      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: 'req-1',
            method: 'machine/restart',
            rpcVersion: '1',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: 1000,
            expiresAt: 6000,
            params: {
              ...(restoreMachineId ? { restoreMachineId } : {}),
              requesterUserId: 'user-1',
              requestToken: 'signed-token',
              requestId: 'restart-1',
            },
          },
        ],
        nextOffset: '1',
        cursor: 'cursor-1',
        upToDate: true,
      });

      await server.start();

      await settled;
      expect(restoredIdentity).toBe(restoreMachineId);
      expect(appendedAtHook).toEqual([
        expect.objectContaining({
          id: 'req-1',
          method: 'machine/restart',
          result: expect.objectContaining({
            type: 'machine/restart_response',
            requestId: 'restart-1',
            accepted: true,
          }),
        }),
      ]);

      server.stop();
    }
  );

  describe.each(['restart', 'upgrade'] as const)('machine %s ACK delivery', (action) => {
    it.each([
      'success',
      'failure',
      'timeout-resolve',
      'timeout-reject',
      'rejected',
      'rejected-failure',
    ] as const)('handles %s without stranding or executing rejected work', async (outcome) => {
      vi.useFakeTimers();
      const fake = createFakeStreamClient();
      const workspaceId = 'workspace-1' as WorkspaceId;
      const machineId = 'machine-1' as MachineId;
      const accepted = !outcome.startsWith('rejected');
      const response = {
        machineId,
        requestId: 'lifecycle-1',
        success: accepted,
        accepted,
        disposition: accepted ? ('accepted' as const) : ('unauthorized' as const),
      };
      const deliveredActions: string[] = [];
      const warnings: string[] = [];
      let resolveAppend: (value: string) => void = () => {};
      let rejectAppend: (reason: Error) => void = () => {};
      const stalledAppend = new Promise<string>((resolve, reject) => {
        resolveAppend = resolve;
        rejectAppend = reject;
      });
      fake.streamClient.appendJson = async (streamId, value) => {
        fake.appended.push({ streamId, value });
        if (outcome === 'failure' || outcome === 'rejected-failure') {
          throw new Error('Synthetic ACK transport failure');
        }
        if (outcome.startsWith('timeout')) return await stalledAppend;
        return 'next-offset';
      };
      const server = new LoroStreamsMachineRpcServer({
        logger: { ...createSilentLogger(), warn: (message) => warnings.push(message) },
        workspaceId,
        machineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        restartMachine: async () => ({ ...response, type: 'machine/restart_response' }),
        upgradeMachine: async () => ({ ...response, type: 'machine/upgrade_response' }),
        onMachineLifecycleResponseSettled: (event) => deliveredActions.push(event.action),
      });
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: 'rpc-lifecycle-1',
            method: `machine/${action}`,
            rpcVersion: '1',
            machineId,
            workspaceId,
            replyTo: 'workspace-1:rpc:res:synthetic-client',
            sentAt: Date.now(),
            expiresAt: Date.now() + 30_000,
            params: {
              requesterUserId: 'synthetic-user',
              requestToken: 'synthetic-token',
              requestId: 'lifecycle-1',
              ...(action === 'upgrade' ? { targetVersion: '1.2.3' } : {}),
            },
          },
        ],
        nextOffset: '1',
        upToDate: true,
      });
      try {
        await server.start();
        await vi.advanceTimersByTimeAsync(0);
        if (outcome.startsWith('timeout')) {
          await vi.advanceTimersByTimeAsync(4_999);
          expect(deliveredActions).toEqual([]);
          await vi.advanceTimersByTimeAsync(1);
          expect(deliveredActions).toEqual([action]);
          if (outcome === 'timeout-resolve') resolveAppend('late-offset');
          else rejectAppend(new Error('Synthetic late ACK failure'));
        }
        await vi.advanceTimersByTimeAsync(2_000);
        expect(deliveredActions).toEqual(accepted ? [action] : []);
        if (accepted) {
          // ACK errors stay diagnostic; no contradictory internal_error response.
          expect(fake.appended.length).toBeGreaterThan(0);
          for (const entry of fake.appended) {
            expect(entry.value).toMatchObject({ result: { accepted: true } });
            expect(entry.value).not.toHaveProperty('error');
          }
          expect(
            warnings.some((message) => message.includes('continuing accepted operation'))
          ).toBe(outcome !== 'success');
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        server.stop();
        vi.useRealTimers();
      }
    });
  });

  it('decrypts Code Collab requests and encrypts Code Collab results by owner session', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const openCodeCollabText = vi.fn(async (): Promise<CodeCollabV2OpenTextOk> => ({
      status: 'ok',
      path: 'src/app.ts',
      digest: `sha256:${'1'.repeat(64)}`,
      text: {
        encoding: 'plain',
        text: 'hello',
        rawBytes: 5,
      },
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      openCodeCollabText,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'code-collab/open-text',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-parent', {
            sessionId: 'session-child',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(openCodeCollabText).toHaveBeenCalledWith({
      sessionId: 'session-child',
      path: 'src/app.ts',
    });
    expect(fake.appended[0]?.streamId).toBe('workspace-1:rpc:res:machine-1');
    const response = fake.appended[0]?.value as {
      result: unknown;
    };
    expect(response.result).toEqual(
      expect.objectContaining({
        type: 'code-collab-v2-content-envelope',
        ownerSessionId: 'session-parent',
      })
    );
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.result as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toEqual({
      status: 'ok',
      path: 'src/app.ts',
      digest: `sha256:${'1'.repeat(64)}`,
      text: {
        encoding: 'plain',
        text: 'hello',
        rawBytes: 5,
      },
    });

    server.stop();
  });

  it.each(['session-parent', 'wrong-owner'])(
    'serves diff manifests and blobs inside the measured owner envelope (owner=%s)',
    async (owner) => {
      const fake = createFakeStreamClient();
      const key = `sha256:${'1'.repeat(64)}`;
      const manifest = {
        status: 'ok' as const,
        base: 'base',
        entries: [
          {
            path: '合成.txt',
            status: 'ok' as const,
            base: null,
            head: { key, rawBytes: 3, format: { encoding: 'utf8' as const } },
          },
        ],
        nextCursor: null,
      };
      const blob = {
        offset: 0,
        length: 3,
        totalBytes: 3,
        encoding: 'gzip-base64' as const,
        data: 'SYNTHETIC_PRIVATE_BYTES',
      };
      const measured: number[] = [];
      const measure = async (context: CodeCollabDiffReadContext, value: unknown) => {
        expect(context.plane).toBe('remote');
        if (context.plane !== 'remote') throw new Error('Remote context required.');
        measured.push(await context.measureResponse(value));
      };
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        resolveCodeCollabOwnerSessionId: async () => 'session-parent' as SessionId,
        openCodeCollabDiffManifest: async (params, context) => {
          expect(params).toEqual({ sessionId: 'child', path: '合成.txt' });
          await measure(context, manifest);
          return manifest;
        },
        readCodeCollabBlob: async (params, context) => {
          expect(params).toEqual({ sessionId: 'child', key, offset: 0, length: 3 });
          await measure(context, blob);
          return blob;
        },
      });
      const inputs = [
        ['code-collab/open-diff-manifest', { sessionId: 'child', path: '合成.txt' }],
        ['code-collab/read-blob', { sessionId: 'child', key, offset: 0, length: 3 }],
      ] as const;
      fake.pushBatch({
        messages: await Promise.all(
          inputs.map(async ([method, params], index) => ({
            jsonrpc: '2.0',
            id: `diff-${index}`,
            method,
            rpcVersion: '1',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: Date.now(),
            expiresAt: Date.now() + 5000,
            params: await encryptCodeCollabV2RpcPayload(owner, params),
          }))
        ),
        nextOffset: '1',
        cursor: '1',
        upToDate: true,
      });
      await server.start();
      try {
        await fake.waitForAppendedCount(2);
        for (const entry of fake.appended) {
          const response = entry.value as {
            method: string;
            result?: CodeCollabV2RpcContentEnvelope;
            error?: { code: string };
          };
          if (owner === 'wrong-owner') {
            expect(response.error?.code).toBe('permission_denied');
            expect(response.result).toBeUndefined();
          } else {
            const expected = response.method === inputs[0][0] ? manifest : blob;
            expect(response.error).toBeUndefined();
            expect(JSON.stringify(response)).not.toContain('SYNTHETIC_PRIVATE_BYTES');
            expect(measured).toContain(
              new TextEncoder().encode(JSON.stringify(response)).byteLength
            );
            expect(await decryptCodeCollabV2RpcPayload(response.result!, owner)).toEqual(expected);
          }
        }
      } finally {
        server.stop();
      }
    }
  );

  it.each(['session-parent', 'wrong-owner'])(
    'authorizes and encrypts file download chunks (owner=%s)',
    async (owner) => {
      const fake = createFakeStreamClient();
      const result = {
        status: 'ok' as const,
        path: 'asset.bin',
        revision: 'a'.repeat(64),
        offset: 0,
        sizeBytes: 3,
        data: 'AP8B',
      };
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        resolveCodeCollabOwnerSessionId: async () => 'session-parent' as SessionId,
        downloadFileChunk: async () => result,
      });
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: 'download-1',
            method: 'file/download-chunk',
            rpcVersion: '1',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: Date.now(),
            expiresAt: Date.now() + 5000,
            params: await encryptCodeCollabV2RpcPayload(owner, {
              sessionId: 'child',
              path: 'asset.bin',
              offset: 0,
            }),
          },
        ],
        nextOffset: '1',
        cursor: '1',
        upToDate: true,
      });
      await server.start();
      try {
        await fake.waitForAppendedCount(1);
        const response = fake.appended[0]?.value as {
          result?: CodeCollabV2RpcContentEnvelope;
          error?: { code: string };
        };
        if (owner === 'wrong-owner') {
          expect(response.result).toBeUndefined();
          expect(response.error?.code).toBe('permission_denied');
        } else {
          expect(response.error).toBeUndefined();
          expect(response.result).not.toHaveProperty('data');
          await expect(
            decryptCodeCollabV2RpcPayload(response.result as CodeCollabV2RpcContentEnvelope, owner)
          ).resolves.toEqual(result);
        }
      } finally {
        server.stop();
      }
    }
  );

  it.each(['session-parent', 'wrong-owner'])(
    'authorizes and encrypts session folder listings (owner=%s)',
    async (owner) => {
      const fake = createFakeStreamClient();
      const result = {
        status: 'ok' as const,
        v: 3 as const,
        path: 'docs',
        entries: [{ name: 'plan.md', type: 'file' as const }],
        truncated: false,
      };
      const listSessionDirectory = vi.fn(async () => result);
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-1' as MachineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        resolveCodeCollabOwnerSessionId: async () => 'session-parent' as SessionId,
        listSessionDirectory,
      });
      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: 'list-1',
            method: 'file/list-dir',
            rpcVersion: '1',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: Date.now(),
            expiresAt: Date.now() + 5000,
            params: await encryptCodeCollabV2RpcPayload(owner, {
              v: 3,
              sessionId: 'child',
              path: 'docs',
            }),
          },
        ],
        nextOffset: '1',
        cursor: '1',
        upToDate: true,
      });
      await server.start();
      try {
        await fake.waitForAppendedCount(1);
        const response = fake.appended[0]?.value as {
          result?: CodeCollabV2RpcContentEnvelope;
          error?: { code: string };
        };
        if (owner === 'wrong-owner') {
          expect(response.result).toBeUndefined();
          expect(response.error?.code).toBe('permission_denied');
          expect(listSessionDirectory).not.toHaveBeenCalled();
        } else {
          expect(response.error).toBeUndefined();
          expect(JSON.stringify(response)).not.toContain('plan.md');
          await expect(
            decryptCodeCollabV2RpcPayload(response.result as CodeCollabV2RpcContentEnvelope, owner)
          ).resolves.toEqual(result);
        }
      } finally {
        server.stop();
      }
    }
  );

  it('serves file/preview through the owner-scoped encrypted envelope', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const previewFile = vi.fn(async () => ({
      status: 'ok' as const,
      v: 3 as const,
      path: 'assets/logo.png',
      digest: `sha256:${'2'.repeat(64)}` as `sha256:${string}`,
      kind: 'binary' as const,
      content: { encoding: 'base64' as const, data: 'iVBO', rawBytes: 3 },
      mimeType: 'image/png',
      sizeBytes: 3,
      readonly: true,
    }));
    const resolveCodeCollabOwnerSessionId = vi.fn(
      async (): Promise<SessionId> => 'session-parent' as SessionId
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveCodeCollabOwnerSessionId,
      previewFile,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'file/preview',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-parent', {
            v: 3,
            sessionId: 'session-child',
            path: 'assets/logo.png',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(previewFile).toHaveBeenCalledWith({
      v: 3,
      sessionId: 'session-child',
      path: 'assets/logo.png',
    });
    const response = fake.appended[0]?.value as { result: unknown };
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.result as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toMatchObject({ status: 'ok', kind: 'binary', mimeType: 'image/png' });

    server.stop();
  });

  it('rejects a file/preview request whose envelope owner is not the session owner', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const previewFile = vi.fn();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveCodeCollabOwnerSessionId: vi.fn(
        async (): Promise<SessionId> => 'session-parent' as SessionId
      ),
      previewFile,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'file/preview',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-wrong-owner', {
            v: 3,
            sessionId: 'session-child',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    // The read must not run at all: swapping the session id is exactly how a
    // client would try to read another session's workspace.
    expect(previewFile).not.toHaveBeenCalled();
    const response = fake.appended[0]?.value as { error: { code: string; data?: unknown } };
    expect(response.error.code).toBe('permission_denied');
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.error.data as CodeCollabV2RpcContentEnvelope,
        'session-wrong-owner'
      )
    ).resolves.toMatchObject({ status: 'error', v: 3, code: 'permission_denied' });

    server.stop();
  });

  it('decrypts Code Collab current diff requests and encrypts current diff results', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const openCodeCollabCurrentDiff = vi.fn(
      async (): Promise<CodeCollabV2OpenCurrentDiffResponse> => ({
        status: 'ok',
        path: 'src/app.ts',
        oldSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'old\n',
            rawBytes: 4,
          },
        },
        newSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'new\n',
            rawBytes: 4,
          },
        },
        add: 1,
        del: 1,
      })
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      openCodeCollabCurrentDiff,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'code-collab/open-current-diff',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-parent', {
            sessionId: 'session-child',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(openCodeCollabCurrentDiff).toHaveBeenCalledWith({
      sessionId: 'session-child',
      path: 'src/app.ts',
    });
    const response = fake.appended[0]?.value as {
      result: unknown;
    };
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.result as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toEqual({
      status: 'ok',
      path: 'src/app.ts',
      oldSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'old\n',
          rawBytes: 4,
        },
      },
      newSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'new\n',
          rawBytes: 4,
        },
      },
      add: 1,
      del: 1,
    });

    server.stop();
  });

  it('decrypts Code Collab turn diff requests and encrypts turn diff results', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const openCodeCollabTurnDiff = vi.fn(async (): Promise<CodeCollabV2OpenTurnDiffResponse> => ({
      status: 'ok',
      path: 'src/app.ts',
      turnId: 'turn-1',
      oldSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'old\n',
          rawBytes: 4,
        },
      },
      newSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'new\n',
          rawBytes: 4,
        },
      },
      add: 1,
      del: 1,
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      openCodeCollabTurnDiff,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'code-collab/open-turn-diff',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-parent', {
            sessionId: 'session-child',
            turnId: 'turn-1',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(openCodeCollabTurnDiff).toHaveBeenCalledWith({
      sessionId: 'session-child',
      turnId: 'turn-1',
      path: 'src/app.ts',
    });
    const response = fake.appended[0]?.value as {
      result: unknown;
    };
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.result as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toEqual({
      status: 'ok',
      path: 'src/app.ts',
      turnId: 'turn-1',
      oldSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'old\n',
          rawBytes: 4,
        },
      },
      newSnapshot: {
        kind: 'text',
        text: {
          encoding: 'plain',
          text: 'new\n',
          rawBytes: 4,
        },
      },
      add: 1,
      del: 1,
    });

    server.stop();
  });

  it('rejects Code Collab requests when the envelope owner does not match the business session owner', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const openCodeCollabText = vi.fn(async (): Promise<CodeCollabV2OpenTextOk> => ({
      status: 'ok',
      path: 'src/app.ts',
      digest: `sha256:${'1'.repeat(64)}`,
      text: {
        encoding: 'plain',
        text: 'hello',
        rawBytes: 5,
      },
    }));
    const resolveCodeCollabOwnerSessionId = vi.fn(
      async (): Promise<SessionId> => 'session-parent' as SessionId
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveCodeCollabOwnerSessionId,
      openCodeCollabText,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'code-collab/open-text',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-wrong-owner', {
            sessionId: 'session-child',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(resolveCodeCollabOwnerSessionId).toHaveBeenCalledWith('session-child');
    expect(openCodeCollabText).not.toHaveBeenCalled();
    const response = fake.appended[0]?.value as {
      error: { code: string; message: string; data?: unknown };
    };
    expect(response.error).toMatchObject({
      code: 'permission_denied',
      message: 'Code Collab RPC owner session mismatch.',
    });
    expect(response.error.data).toEqual(
      expect.objectContaining({
        type: 'code-collab-v2-content-envelope',
        ownerSessionId: 'session-wrong-owner',
      })
    );
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.error.data as CodeCollabV2RpcContentEnvelope,
        'session-wrong-owner'
      )
    ).resolves.toMatchObject({
      status: 'error',
      code: 'permission_denied',
      message: 'Code Collab RPC owner session mismatch.',
    });

    server.stop();
  });

  it('encrypts Code Collab error payload data by owner session', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const serviceError = Object.assign(new Error('Denied'), {
      code: 'permission_denied',
      toRpcError: () => ({
        status: 'error' as const,
        code: 'permission_denied' as const,
        message: 'Denied',
      }),
    });
    const openCodeCollabText = vi.fn(async () => {
      throw serviceError;
    });

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      openCodeCollabText,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'code-collab/open-text',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: await encryptCodeCollabV2RpcPayload('session-parent', {
            sessionId: 'session-child',
            path: 'src/app.ts',
          }),
        },
      ],
      nextOffset: '1',
      cursor: 'cursor-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    const response = fake.appended[0]?.value as {
      error: { code: string; message: string; data?: unknown };
    };
    expect(response.error).toMatchObject({
      code: 'permission_denied',
      message: 'Denied',
    });
    expect(response.error.data).toEqual(
      expect.objectContaining({
        type: 'code-collab-v2-content-envelope',
        ownerSessionId: 'session-parent',
      })
    );
    await expect(
      decryptCodeCollabV2RpcPayload(
        response.error.data as CodeCollabV2RpcContentEnvelope,
        'session-parent'
      )
    ).resolves.toEqual({
      status: 'error',
      code: 'permission_denied',
      message: 'Denied',
    });

    server.stop();
  });

  it('handles local project control RPC requests and appends a success response', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const localProjectId = 'local-project-1' as LocalProjectId;
    const fake = createFakeStreamClient();
    const dispatchLocalProjectControl = vi.fn(async (): Promise<LocalProjectControlResponse> => ({
      ok: true,
      type: 'local-project/sync-history',
      result: {
        listed: 0,
        lastListedAt: 1,
        sessions: [],
      },
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      dispatchLocalProjectControl,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-project-1',
          method: 'local-project/control',
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            request: {
              type: 'local-project/sync-history',
              machineId,
              workspaceId,
              localProjectId,
              provider: codexProvider,
            },
          },
        },
      ],
      nextOffset: 'project-1',
      cursor: 'cursor-project-1',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(dispatchLocalProjectControl).toHaveBeenCalledWith({
      type: 'local-project/sync-history',
      machineId,
      workspaceId,
      localProjectId,
      provider: codexProvider,
    });
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-project-1',
        method: 'local-project/control',
        result: expect.objectContaining({
          ok: true,
          type: 'local-project/sync-history',
        }),
      })
    );

    server.stop();
  });

  it('returns rpc_version_mismatch when request version is unsupported', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-2',
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '0',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            configId,
          },
        },
      ],
      nextOffset: '2',
      cursor: 'cursor-2',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-2',
        method: 'machine/acp-capabilities-refresh',
        error: expect.objectContaining({
          code: 'rpc_version_mismatch',
        }),
      })
    );

    server.stop();
  });

  it('handles machine ACP capability refresh requests with the explicit refresh branch', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const refreshMachineAcpCapabilities = vi.fn(
      async (): Promise<MachineAcpCapabilitiesRefreshResponse> => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId,
        configId,
        cliType: 'custom' as const,
        agentType: 'custom-agent' as const,
        success: true,
        modes: [{ id: 'agent', name: 'Agent' }],
        models: [{ modelId: 'gpt-5', name: 'GPT-5' }],
        configOptions: [],
      })
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-3',
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            configId,
          },
        },
      ],
      nextOffset: '3',
      cursor: 'cursor-3',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(refreshMachineAcpCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({
        configId,
        // Absent on the wire means "the machine may answer from its cache".
        force: false,
        onAcpBinaryProgress: expect.any(Function),
      })
    );
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-3',
        method: 'machine/acp-capabilities-refresh',
        result: expect.objectContaining({
          type: 'machine/acp-capabilities-refresh_response',
          success: true,
        }),
      })
    );

    server.stop();
  });

  it('forwards a forced capability refresh so the machine cannot answer from its cache', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    const refreshMachineAcpCapabilities = vi.fn(
      async (): Promise<MachineAcpCapabilitiesRefreshResponse> => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId,
        configId,
        cliType: 'custom' as const,
        agentType: 'custom-agent' as const,
        success: true,
      })
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-forced',
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: { configId, force: true },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(refreshMachineAcpCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ configId, force: true })
    );

    server.stop();
  });

  it('aborts capability work and suppresses progress after an exact cancel request', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const keptConfigId = 'config-2' as AgentConfigId;
    const fake = createFakeStreamClient();
    const pendingRefreshes = new Map<
      AgentConfigId,
      {
        signal: AbortSignal;
        onProgress?: (message: MachineAcpBinaryProgressMessage) => void;
        resolve: (response: MachineAcpCapabilitiesRefreshResponse) => void;
      }
    >();
    const refreshMachineAcpCapabilities = vi.fn(
      ({ configId: requestConfigId, signal, onAcpBinaryProgress }) =>
        new Promise<MachineAcpCapabilitiesRefreshResponse>((resolve) => {
          pendingRefreshes.set(requestConfigId, {
            signal,
            onProgress: onAcpBinaryProgress,
            resolve,
          });
        })
    );
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities,
    });

    const baseRefreshRequest = {
      jsonrpc: '2.0' as const,
      method: 'machine/acp-capabilities-refresh' as const,
      rpcVersion: '1',
      machineId,
      workspaceId,
      replyTo: 'workspace-1:rpc:res:machine-1',
      sentAt: Date.now(),
      expiresAt: Date.now() + 5000,
      params: {},
    };
    fake.pushBatch({
      messages: [
        {
          ...baseRefreshRequest,
          id: 'refresh-to-cancel',
          params: { ...baseRefreshRequest.params, configId },
        },
        {
          ...baseRefreshRequest,
          id: 'refresh-to-keep',
          params: { ...baseRefreshRequest.params, configId: keptConfigId },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: false,
    });
    await server.start();
    await vi.waitFor(() => expect(pendingRefreshes.size).toBe(2));

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'cancel-refresh',
          method: 'machine/acp-capabilities-refresh-cancel',
          rpcVersion: '1',
          machineId,
          workspaceId,
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: { requestId: 'refresh-to-cancel' },
        },
      ],
      nextOffset: '5',
      cursor: 'cursor-5',
      upToDate: true,
    });

    await vi.waitFor(() => expect(pendingRefreshes.get(configId)?.signal.aborted).toBe(true));
    expect(pendingRefreshes.get(keptConfigId)?.signal.aborted).toBe(false);

    const lateProgress: MachineAcpBinaryProgressMessage = {
      type: 'machine/acp-binary-progress',
      machineId,
      agentType: 'codex',
      status: 'downloading',
      percent: 50,
    };
    pendingRefreshes.get(configId)?.onProgress?.(lateProgress);
    pendingRefreshes.get(keptConfigId)?.onProgress?.(lateProgress);
    pendingRefreshes.get(configId)?.resolve({
      type: 'machine/acp-capabilities-refresh_response',
      machineId,
      configId,
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
      modes: [],
      models: [],
      availableCommands: [],
    });
    pendingRefreshes.get(keptConfigId)?.resolve({
      type: 'machine/acp-capabilities-refresh_response',
      machineId,
      configId: keptConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
      modes: [],
      models: [],
      availableCommands: [],
    });

    await vi.waitFor(() => expect(fake.appended).toHaveLength(2));
    expect(fake.appended.map((entry) => entry.value)).toEqual([
      expect.objectContaining({
        id: 'refresh-to-keep',
        result: expect.objectContaining({ type: 'machine/acp-binary-progress' }),
      }),
      expect.objectContaining({
        id: 'refresh-to-keep',
        result: expect.objectContaining({ type: 'machine/acp-capabilities-refresh_response' }),
      }),
    ]);

    server.stop();
  });

  it('appends ACP binary progress before the final refresh response', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const fake = createFakeStreamClient();
    fake.streamClient.appendJson = vi.fn(async (streamId: string, value: unknown) => {
      const resultType = (value as { result?: { type?: string } }).result?.type;
      if (resultType === 'machine/acp-binary-progress') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      fake.appended.push({ streamId, value });
      return 'next-offset';
    });
    const refreshMachineAcpCapabilities = vi.fn(
      async ({ onAcpBinaryProgress }): Promise<MachineAcpCapabilitiesRefreshResponse> => {
        onAcpBinaryProgress?.({
          type: 'machine/acp-binary-progress',
          machineId,
          agentType: 'codex',
          status: 'downloading',
          percent: 10,
        });
        return {
          type: 'machine/acp-capabilities-refresh_response',
          machineId,
          configId,
          cliType: 'builtin',
          agentType: 'codex',
          success: true,
          modes: [],
          models: [],
        };
      }
    );

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-progress',
          method: 'machine/acp-capabilities-refresh',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            configId,
          },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(2);
    });

    expect(
      fake.appended.map((entry) => (entry.value as { result?: { type?: string } }).result?.type)
    ).toEqual(['machine/acp-binary-progress', 'machine/acp-capabilities-refresh_response']);

    server.stop();
  });

  it.each(['api-key', 'oauth', undefined])(
    'forwards selected ACP method %s and appends authorization before the final response',
    async (methodId) => {
      const workspaceId = 'workspace-1' as WorkspaceId;
      const machineId = 'machine-1' as MachineId;
      const fake = createFakeStreamClient();
      const authenticateMachineAcp = vi.fn(
        async ({
          onProgress,
          methodId: selectedMethodId,
        }): Promise<MachineAcpAuthenticateResponse> => {
          expect(selectedMethodId).toBe(methodId);
          onProgress?.({
            type: 'machine/acp-authentication-progress',
            machineId,
            requestId: 'auth-1',
            agentType: 'kimi',
            status: 'authorization',
            authorizationUrl: 'https://www.kimi.com/code/authorize_device?user_code=GI5T-ACD0',
            userCode: 'GI5T-ACD0',
            expiresInSeconds: 1800,
          });
          return {
            type: 'machine/acp-authenticate_response',
            machineId,
            requestId: 'auth-1',
            agentType: 'kimi',
            success: true,
            disposition: 'authenticated',
          };
        }
      );
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: fake.streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        authenticateMachineAcp,
      });

      fake.pushBatch({
        messages: [
          {
            jsonrpc: '2.0',
            id: 'req-auth',
            method: 'machine/acp-authenticate',
            rpcVersion: '1',
            machineId: 'machine-1',
            workspaceId: 'workspace-1',
            replyTo: 'workspace-1:rpc:res:machine-1',
            sentAt: Date.now(),
            expiresAt: Date.now() + 5000,
            params: {
              requestId: 'auth-1',
              action: 'start',
              configId,
              rpcSecretVersion: 2,
              ...(methodId === undefined ? {} : { methodId }),
            },
          },
        ],
        nextOffset: '5',
        cursor: 'cursor-5',
        upToDate: true,
      });

      await server.start();

      await vi.waitFor(() => {
        expect(fake.appended).toHaveLength(2);
      });

      expect(authenticateMachineAcp).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'auth-1',
          action: 'start',
          configId,
          methodId,
          onProgress: expect.any(Function),
        })
      );
      expect(
        fake.appended.map((entry) => (entry.value as { result?: { type?: string } }).result?.type)
      ).toEqual(['machine/acp-authentication-progress', 'machine/acp-authenticate_response']);

      server.stop();
    }
  );

  it('handles session preview create RPC requests', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const sessionId = 'session-1' as SessionId;
    const fake = createFakeStreamClient();
    const createSessionPreview = vi.fn(async (): Promise<SessionPreviewCreateResponse> => ({
      type: 'session/preview-create_response',
      sessionId,
      success: false,
      error: 'tunnel_not_configured',
      message: 'Remote preview is not configured.',
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      createSessionPreview,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-preview',
          method: 'session/preview-create',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            proof: previewProof,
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
          },
        },
      ],
      nextOffset: '4',
      cursor: 'cursor-4',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(1);
    });

    expect(createSessionPreview).toHaveBeenCalledWith({
      proof: previewProof,
      sessionId,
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
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-preview',
        method: 'session/preview-create',
        result: expect.objectContaining({
          type: 'session/preview-create_response',
          success: false,
          error: 'tunnel_not_configured',
        }),
      })
    );

    server.stop();
  });

  it('returns the project member probe through the request reply stream', async () => {
    const fake = createFakeStreamClient();
    const result = {
      type: 'project/probe-local-member' as const,
      repoFullName: 'acme/api',
      isGit: true,
      submodules: [{ path: 'proto', url: '../proto.git', repoFullName: 'acme/proto' }],
    };
    const server = new LoroStreamsMachineRpcServer({
      now: () => 1,
      logger: createSilentLogger(),
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      probeLocalProjectMember: async ({ localProjectId, requestedByUserId }) => {
        if (localProjectId !== 'local-1' || requestedByUserId !== 'user-1')
          throw new Error('Access denied');
        return result;
      },
    });
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'probe-1',
          method: 'project/probe-local-member',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:client',
          sentAt: 1,
          expiresAt: 5001,
          params: { localProjectId: 'local-1', requestedByUserId: 'user-1' },
        },
      ],
      nextOffset: '1',
      cursor: '1',
      upToDate: true,
    });
    await server.start();
    try {
      await fake.waitForAppendedCount(1);
      expect(fake.appended[0]).toMatchObject({
        streamId: 'workspace-1:rpc:res:client',
        value: { id: 'probe-1', method: 'project/probe-local-member', result },
      });
    } finally {
      server.stop();
    }
  });

  it('handles local project git state RPC requests', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const localProjectId = 'local-project-1' as LocalProjectId;
    const fake = createFakeStreamClient();
    const getLocalProjectGitState = vi.fn(async () => ({
      type: 'local-project/git-state_response' as const,
      machineId,
      workspaceId,
      localProjectId,
      success: true as const,
      observedAtMs: 123,
      state: { git: false as const },
    }));

    const listLocalProjectBranches = vi.fn(async () => ({
      type: 'local-project/list-branches_response' as const,
      machineId,
      workspaceId,
      localProjectId,
      success: true as const,
      observedAtMs: 456,
      result: {
        git: true as const,
        currentBranch: 'main',
        defaultBranch: 'main',
        pinnedBranches: ['main'],
        branches: ['main'],
        truncated: false,
        totalCount: 1,
      },
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: fake.streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      getLocalProjectGitState,
      listLocalProjectBranches,
    });

    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id: 'req-local-git',
          method: 'local-project/git-state',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            localProjectId: 'local-project-1',
            requestedByUserId: 'user-1',
          },
        },
        {
          jsonrpc: '2.0',
          id: 'req-local-branches',
          method: 'local-project/list-branches',
          rpcVersion: '1',
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          replyTo: 'workspace-1:rpc:res:machine-1',
          sentAt: Date.now(),
          expiresAt: Date.now() + 5000,
          params: {
            localProjectId: 'local-project-1',
            requestedByUserId: 'user-1',
            query: 'ma',
            limit: 10,
          },
        },
      ],
      nextOffset: '5',
      cursor: 'cursor-5',
      upToDate: true,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(fake.appended).toHaveLength(2);
    });

    expect(getLocalProjectGitState).toHaveBeenCalledWith({
      localProjectId,
      requestedByUserId: 'user-1',
    });
    expect(listLocalProjectBranches).toHaveBeenCalledWith({
      localProjectId,
      requestedByUserId: 'user-1',
      query: 'ma',
      limit: 10,
      cursor: undefined,
    });
    expect(fake.appended[0]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-local-git',
        method: 'local-project/git-state',
        result: expect.objectContaining({
          type: 'local-project/git-state_response',
          success: true,
          state: { git: false },
        }),
      })
    );
    expect(fake.appended[1]?.value).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        id: 'req-local-branches',
        method: 'local-project/list-branches',
        result: expect.objectContaining({
          type: 'local-project/list-branches_response',
          success: true,
          result: expect.objectContaining({ git: true, branches: ['main'] }),
        }),
      })
    );

    server.stop();
  });

  it('resumes request streaming from the retained head after cursor expiration', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const appended: Array<{ streamId: string; value: unknown }> = [];
    const seenOffsets: string[] = [];
    let readCount = 0;

    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async (streamId: string, value: unknown) => {
        appended.push({ streamId, value });
        return 'next-offset';
      }),
      readJsonLive: vi.fn(
        async (_streamId: string, state, onBatch, options?: { signal?: AbortSignal }) => {
          readCount += 1;
          seenOffsets.push(state.nextOffset ?? 'missing');

          if (readCount === 1) {
            throw new LoroStreamsGatewayError('cursor expired', 410);
          }

          if (readCount === 2) {
            await onBatch({
              messages: [
                {
                  jsonrpc: '2.0',
                  id: 'req-expired',
                  method: 'machine/status',
                  rpcVersion: '1',
                  machineId: 'machine-1',
                  workspaceId: 'workspace-1',
                  replyTo: 'workspace-1:rpc:res:machine-1',
                  sentAt: Date.now(),
                  expiresAt: Date.now() + 5000,
                  params: {},
                },
              ],
              nextOffset: '5',
              cursor: 'cursor-5',
              upToDate: true,
            });
          }

          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
      ),
    };

    const getMachineStatus = vi.fn(async (): Promise<MachineStatusResponse> => ({
      type: 'machine/status_response' as const,
      machineId,
      success: true,
      resources: {
        totalMemoryGB: 16,
        usedMemoryGB: 8,
        freeMemoryGB: 8,
        totalCpus: 8,
        cpuUsagePercent: 25,
      },
    }));

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient,
      getMachineStatus,
      refreshMachineAcpCapabilities: vi.fn(),
    });

    await server.start();

    await vi.waitFor(() => {
      expect(appended).toHaveLength(1);
    });

    expect(seenOffsets.slice(0, 2)).toEqual(['-1', '-1']);
    expect(getMachineStatus).toHaveBeenCalledTimes(1);

    server.stop();
  });

  it('backs off rate-limited reads, resets on ordinary failures and cancels the wait on stop', async () => {
    vi.useFakeTimers({ now: 0 });
    const reads: number[] = [];
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-1' as MachineId,
      streamClient: {
        ensureJsonStream: async () => {},
        appendJson: async () => 'next-offset',
        readJsonLive: async () => {
          reads.push(Date.now());
          if (reads.length === 3) throw new Error('connection reset');
          throw new LoroStreamsGatewayError('rate limited', 429);
        },
      },
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
    });
    try {
      await server.start();
      await vi.advanceTimersByTimeAsync(21_000);
      expect(reads).toEqual([0, 5_000, 15_000, 16_000, 21_000]);
      server.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      server.stop();
      vi.useRealTimers();
    }
  });

  it('stops the request loop and notifies on a non-retriable token auth failure', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const authError = new LoroStreamsTokenAuthError(
      'Failed to fetch Loro Streams token (status=403 detail={"error":"Forbidden"})',
      403,
      '{"error":"Forbidden"}'
    );

    let readCount = 0;
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async () => 'next-offset'),
      readJsonLive: vi.fn(async () => {
        readCount += 1;
        throw authError;
      }),
    };

    const onFatalAuthFailure = vi.fn();

    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      onFatalAuthFailure,
    });

    await server.start();

    await vi.waitFor(() => {
      expect(onFatalAuthFailure).toHaveBeenCalledTimes(1);
    });

    expect(onFatalAuthFailure).toHaveBeenCalledWith(authError);

    // Give the loop a chance to retry — it must not, because a revoked
    // token will never succeed and spamming 403s was the original bug.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readCount).toBe(1);

    server.stop();
  });

  it('aborts in-flight capability work when a token auth failure stops the loop', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const authError = new LoroStreamsTokenAuthError('synthetic revoked token', 403, '{}');
    let refreshSignal: AbortSignal | undefined;
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const streamClient: LoroStreamsJsonStreamClient = {
      ensureJsonStream: vi.fn(async () => {}),
      appendJson: vi.fn(async () => 'next-offset'),
      readJsonLive: vi.fn(async (_streamId, _state, onBatch) => {
        await onBatch({
          messages: [
            {
              jsonrpc: '2.0',
              id: 'refresh-in-flight',
              method: 'machine/acp-capabilities-refresh',
              rpcVersion: '1',
              machineId,
              workspaceId,
              replyTo: 'workspace-1:rpc:res:machine-1',
              sentAt: Date.now(),
              expiresAt: Date.now() + 5000,
              params: { configId },
            },
          ],
          nextOffset: '1',
          cursor: 'cursor-1',
          upToDate: true,
        });
        await started;
        throw authError;
      }),
    };
    const onFatalAuthFailure = vi.fn();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(
        ({ signal }) =>
          new Promise<MachineAcpCapabilitiesRefreshResponse>(() => {
            refreshSignal = signal;
            refreshStarted();
          })
      ),
      onFatalAuthFailure,
    });

    await server.start();
    await vi.waitFor(() => expect(onFatalAuthFailure).toHaveBeenCalledWith(authError));
    expect(refreshSignal?.aborted).toBe(true);
  });

  it('keeps listening when recreating a missing request stream fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const workspaceId = 'workspace-1' as WorkspaceId;
      const machineId = 'machine-1' as MachineId;
      let ensureCalls = 0;
      let reads = 0;
      const streamClient: LoroStreamsJsonStreamClient = {
        ensureJsonStream: vi.fn(async () => {
          ensureCalls += 1;
          if (ensureCalls === 2) throw new Error('synthetic gateway unavailable');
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
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
      });

      await server.start();
      await vi.waitFor(() => expect(ensureCalls).toBe(2));
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(reads).toBe(3));
      // Start, the failed recreate, then the retried recreate.
      expect(ensureCalls).toBe(3);
      server.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('round trips typed simulator commands and isolates unavailable and denied controls', async () => {
  const wire: unknown[] = [];
  const recipient = await createRpcSecretRecipient();
  const requests = createFakeStreamClient(),
    responses = createFakeStreamClient();
  const forward =
    (destination: ReturnType<typeof createFakeStreamClient>) =>
    async (_streamId: string, value: unknown) => {
      wire.push(value);
      destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
      return '1';
    };
  const server = new LoroStreamsMachineRpcServer({
    logger: createSilentLogger(),
    workspaceId: 'w' as WorkspaceId,
    machineId: 'm' as MachineId,
    streamClient: { ...requests.streamClient, appendJson: forward(responses) },
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    controlIosSimulator: async (params) => {
      if (params.proof.requestToken !== 'synthetic-preview-proof') throw new Error('Access denied');
      return {
        type: 'ios-simulator/control_response',
        sessionId: params.sessionId,
        success: true,
        preview:
          params.command.action === 'start'
            ? {
                operationId: 'op',
                udid: params.command.udid,
                phase: 'ready',
                transport: 'remote',
                viewerUrl: 'https://viewer.example/?token=synthetic-viewer-secret',
              }
            : undefined,
      };
    },
  });
  const client = new LoroStreamsMachineRpcClient({
    workspaceId: 'w',
    machineId: 'm',
    streamClient: { ...responses.streamClient, appendJson: forward(requests) },
  });
  await server.start();
  try {
    const result = await client.requestIosSimulatorControl({
      sessionId: 's',
      requestedByUserId: 'u',
      command: { action: 'start', udid: '5519cb11-71c9-46d9-aeff-73c96f1104e0' },
      proof: previewProof,
      responseRecipient: recipient,
    });
    expect(result).toMatchObject({
      success: true,
      preview: {
        phase: 'ready',
        viewerUrl: 'https://viewer.example/?token=synthetic-viewer-secret',
        udid: '5519cb11-71c9-46d9-aeff-73c96f1104e0',
      },
    });
    expect(JSON.stringify(wire)).not.toContain('synthetic-viewer-secret');
    expect(JSON.stringify(wire)).not.toContain('https://viewer.example');
    expect(IosSimulatorRemoteResponseSchema.safeParse(result).success).toBe(false);
    const envelopeResponse = wire.find(
      (v): v is { result: unknown } => typeof v === 'object' && v !== null && 'result' in v
    );
    const envelope = IosSimulatorRemoteResponseSchema.parse(envelopeResponse?.result).preview
      ?.viewerUrlEnvelope;
    if (!envelope) throw Error('Missing encrypted viewer capability');
    const context = getIosSimulatorViewerSecretContext({
      workspaceId: 'w',
      machineId: 'm',
      sessionId: 's',
      requestId: previewProof.requestId,
    });
    await expect((await createRpcSecretRecipient()).decrypt(envelope, context)).rejects.toThrow();
    await expect(recipient.decrypt(envelope, context + 'other-request')).rejects.toThrow();

    const denied = await client.requestIosSimulatorControl({
      sessionId: 's',
      requestedByUserId: 'u',
      command: { action: 'list' },
      proof: { ...previewProof, requestToken: 'forged' },
      responseRecipient: recipient,
    });
    expect(denied).toMatchObject({ success: false, sessionId: 's', error: 'failed' });
  } finally {
    client.stop();
    server.stop();
  }
});

it('delivers Provider quota refresh results for the exact persisted config', async () => {
  const fake = createFakeStreamClient();
  const workspaceId = 'quota-workspace' as WorkspaceId;
  const machineId = 'quota-machine' as MachineId;
  const result = {
    type: 'machine/provider-rate-limits-refresh_response' as const,
    machineId,
    configId: 'quota-provider' as AgentConfigId,
    success: true,
  };
  const server = new LoroStreamsMachineRpcServer({
    logger: createSilentLogger(),
    workspaceId,
    machineId,
    streamClient: fake.streamClient,
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    refreshMachineProviderRateLimits: async (id) => ({
      ...result,
      success: id === result.configId,
    }),
  });
  fake.pushBatch({
    messages: [
      {
        jsonrpc: '2.0',
        id: 'quota-request',
        rpcVersion: '1',
        method: 'machine/provider-rate-limits-refresh',
        machineId,
        workspaceId,
        replyTo: `${workspaceId}:rpc:res:client`,
        sentAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        params: { configId: result.configId },
      },
    ],
    nextOffset: '1',
    cursor: '1',
    upToDate: true,
  });
  await server.start();
  try {
    await fake.waitForAppendedCount(1);
    expect(fake.appended[0]?.value).toMatchObject({
      id: 'quota-request',
      method: 'machine/provider-rate-limits-refresh',
      result,
    });
  } finally {
    server.stop();
  }
});

it('bounds owner subscriptions separately from reads, sends and controls', async () => {
  const fake = createFakeStreamClient();
  let enter!: () => void, releaseWait!: () => void;
  const entered = {
    promise: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    resolve: () => enter(),
  };
  const release = {
    promise: new Promise<void>((resolve) => {
      releaseWait = resolve;
    }),
    resolve: () => releaseWait(),
  };
  let active = 0;
  const server = new LoroStreamsMachineRpcServer({
    workspaceId: 'synthetic-workspace' as WorkspaceId,
    machineId: 'synthetic-machine' as MachineId,
    now: () => 1,
    maxConcurrentRequests: 1,
    maxPendingRequests: 1,
    logger: createSilentLogger(),
    streamClient: fake.streamClient,
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    historyRequestRejections: createHistoryRejectionStore(),
    resolveSessionHistoryOwnerSessionId: async (id) => id,
    subscribeSessionHistory: async ({ signal }) => {
      if (++active === 128) entered.resolve();
      try {
        await release.promise;
      } finally {
        active--;
      }
      if (signal?.aborted) throw signal.reason;
    },
    authorizeSessionHistoryRead: async () => true,
    readSessionHistory: async ({ sessionId, query }) => ({
      type: 'session/history-read_response',
      sessionId,
      success: true,
      historyRevision: 2,
      historyCount: 1,
      result:
        query.kind === 'count'
          ? 1
          : { state: 'ready', checkpoint: 'checkpoint-2', ids: ['synthetic-body'] },
    }),
    authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
    writeSessionHistory: async ({ sessionId, operation }) => ({
      type: 'session/history-write_response',
      sessionId,
      operation,
      success: true,
      result: { status: 'accepted', turnId: 'synthetic-input', active: true },
    }),
    pingMachine: async ({ requestId }) => ({
      type: 'machine/ping_response',
      machineId: 'synthetic-machine' as MachineId,
      requestId,
      success: true,
    }),
  });
  const base = {
    jsonrpc: '2.0',
    rpcVersion: '1',
    workspaceId: 'synthetic-workspace',
    machineId: 'synthetic-machine',
    replyTo: 'synthetic-replies',
    sentAt: 1,
    expiresAt: 30_001,
  };
  const subscribe = async (id: string) => ({
    ...base,
    id,
    method: 'session/history-subscribe',
    params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
      sessionId: 'synthetic-session',
      readProof: 'synthetic-proof',
      subscription: { action: 'open', id: crypto.randomUUID(), checkpoint: 'checkpoint-1' },
    }),
  });
  await server.start();
  try {
    fake.pushBatch({
      messages: await Promise.all(
        Array.from({ length: 128 }, (_, i) => subscribe(`subscription-${i}`))
      ),
      upToDate: true,
    });
    await entered.promise;
    fake.pushBatch({
      messages: [
        await subscribe('overflow'),
        {
          ...base,
          id: 'ordinary',
          method: 'session/history-read',
          params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
            sessionId: 'synthetic-session',
            query: { kind: 'count' },
          }),
        },
        {
          ...base,
          id: 'send',
          method: 'session/history-write',
          params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
            sessionId: 'synthetic-session',
            operation: 'accept_input_and_dispatch',
            payload: {},
          }),
        },
        { ...base, id: 'ping', method: 'machine/ping', params: { requestId: 'synthetic-ping' } },
      ],
      upToDate: true,
    });
    await fake.waitForAppendedCount(4);
    expect(active).toBe(128);
    const replies = new Map(
      fake.appended.map(({ value }) => [
        (value as { id: string }).id,
        value as { result: CodeCollabV2RpcContentEnvelope },
      ])
    );
    expect([...replies.keys()].sort()).toEqual(['ordinary', 'overflow', 'ping', 'send']);
    expect(replies.get('overflow')).toMatchObject({
      error: { code: 'rpc_request_capacity_exceeded' },
    });
    expect(
      await decryptCodeCollabV2RpcPayload(replies.get('ordinary')!.result, 'synthetic-session')
    ).toMatchObject({ success: true, result: 1 });
    expect(
      await decryptCodeCollabV2RpcPayload(replies.get('send')!.result, 'synthetic-session')
    ).toMatchObject({ success: true, result: { status: 'accepted' } });
    release.resolve();
    await fake.waitForAppendedCount(132);
    expect(active).toBe(0);
    const closed = fake.appended.find(
      ({ value }) => (value as { id: string }).id === 'subscription-0'
    )!.value as { result: CodeCollabV2RpcContentEnvelope };
    expect(await decryptCodeCollabV2RpcPayload(closed.result, 'synthetic-session')).toMatchObject({
      type: 'session/history-subscription_response',
      event: 'closed',
    });
  } finally {
    release.resolve();
    server.stop();
  }
});

it.each([true, false])(
  'streams owner checkpoints and checks the current read grant before delivery (allowed: %s)',
  async (allowed) => {
    const requests = createFakeStreamClient();
    const responses = createFakeStreamClient();
    const forward =
      (destination: ReturnType<typeof createFakeStreamClient>) =>
      async (_id: string, value: unknown) => {
        destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
        return '1';
      };
    let release!: () => void;
    let first!: () => void;
    const waitForRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitForFirst = new Promise<void>((resolve) => {
      first = resolve;
    });
    const workspaceId = 'synthetic-workspace' as WorkspaceId;
    const machineId = 'synthetic-machine' as MachineId;
    const sessionId = 'synthetic-session' as SessionId;
    const subscriptionId = crypto.randomUUID();
    const wire: unknown[] = [];
    const checkpoints: string[] = [];
    let current = true;
    const server = new LoroStreamsMachineRpcServer({
      workspaceId,
      machineId,
      logger: createSilentLogger(),
      streamClient: { ...requests.streamClient, appendJson: forward(responses) },
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      historyRequestRejections: createHistoryRejectionStore(),
      resolveSessionHistoryOwnerSessionId: async (id) => id,
      authorizeSessionHistoryRead: async ({ readProof }) =>
        current && readProof === 'synthetic-proof',
      subscribeSessionHistory: async ({ subscription, signal, publish }) => {
        if (subscription.action !== 'open') throw new Error('Unexpected close');
        await publish({ checkpoint: subscription.checkpoint!, revision: 1 }, signal);
        await waitForRelease;
        await publish({ checkpoint: 'owner-2', revision: 2 }, signal);
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: {
        ...responses.streamClient,
        appendJson: async (id, value) => {
          wire.push(value);
          return forward(requests)(id, value);
        },
      },
    });
    await server.start();
    try {
      const subscription = client.requestSessionHistorySubscription({
        sessionId,
        readProof: 'synthetic-proof',
        subscription: { action: 'open', id: subscriptionId, checkpoint: 'owner-1' },
        onPublication: ({ checkpoint }) => {
          checkpoints.push(checkpoint);
          first();
        },
      });
      await waitForFirst;
      expect(checkpoints).toEqual(['owner-1']);
      expect(wire[0]).toMatchObject({
        method: 'session/history-subscribe',
        params: { ownerSessionId: sessionId },
      });
      expect(JSON.stringify(wire)).not.toMatch(/owner-1|synthetic-proof/);
      current = allowed;
      release();
      const result = await subscription;
      if (allowed) {
        expect(result).toMatchObject({ event: 'closed', subscriptionId });
        expect(checkpoints).toEqual(['owner-1', 'owner-2']);
      } else {
        expect(result).toMatchObject({ event: 'closed', error: 'session_history_read_denied' });
        expect(checkpoints).toEqual(['owner-1']);
      }
    } finally {
      release();
      client.stop();
      server.stop();
    }
  }
);

it('keeps stop and steer responsive while automation proof verification is blocked', async () => {
  const fake = createFakeStreamClient();
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let releaseAutomation!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseAutomation = resolve;
  });
  let active = 0;
  const machineId = 'synthetic-machine' as MachineId;
  const sessionId = 'synthetic-session' as SessionId;
  const recipient = await createRpcSecretRecipient();
  const server = new LoroStreamsMachineRpcServer({
    workspaceId: 'synthetic-workspace' as WorkspaceId,
    machineId,
    now: () => 1,
    logger: createSilentLogger(),
    streamClient: fake.streamClient,
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    getAutomationControl: async () => ({
      type: 'machine/automation-control_response',
      machineId,
      success: true,
      runtimeNonce: previewProof.runtimeNonce,
    }),
    controlAutomation: async () => {
      if (++active === 4) signalStarted();
      await release;
      return {
        type: 'session/automation-control_response',
        sessionId,
        success: true,
        result: { type: 'settings', settings: {} },
      };
    },
    cancelSession: async () => ({ type: 'session/cancel_response', sessionId, success: true }),
    steerSession: async ({ userTurnId }) => ({
      type: 'session/steer_response',
      sessionId,
      userTurnId,
      applied: true,
      disposition: 'applied',
    }),
  });
  const base = {
    jsonrpc: '2.0',
    rpcVersion: '1',
    workspaceId: 'synthetic-workspace',
    machineId,
    replyTo: 'synthetic-replies',
    sentAt: 1,
    expiresAt: 30_001,
  };
  try {
    await server.start();
    fake.pushBatch({
      messages: await Promise.all(
        Array.from({ length: 4 }, async (_, index) => ({
          ...base,
          id: `automation-${index}`,
          method: 'session/automation-control',
          params: await encryptCodeCollabV2RpcPayload(sessionId, {
            sessionId,
            requesterUserId: 'user',
            operation: { type: 'settings' },
            proof: { ...previewProof, requestId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${index}` },
            responseKey: recipient.publicKey,
          }),
        }))
      ),
      upToDate: true,
    });
    await started;
    fake.pushBatch({
      messages: [
        { ...base, id: 'stop', method: 'session/cancel', params: { sessionId, turnId: 'turn' } },
        {
          ...base,
          id: 'steer',
          method: 'session/steer',
          params: {
            sessionId,
            expectedTurnId: 'turn',
            userTurnId: 'new-turn',
            userId: 'user',
            timestamp: '2026-01-01',
            inputConfig: { prompt: 'continue' },
          },
        },
        { ...base, id: 'handshake', method: 'machine/automation-control', params: {} },
      ],
      upToDate: true,
    });
    await fake.waitForAppendedCount(3);
    expect(fake.appended.map(({ value }) => value)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'stop', result: expect.objectContaining({ success: true }) }),
        expect.objectContaining({
          id: 'steer',
          result: expect.objectContaining({ applied: true }),
        }),
        expect.objectContaining({
          id: 'handshake',
          result: expect.objectContaining({ success: true }),
        }),
      ])
    );
    releaseAutomation();
    await fake.waitForAppendedCount(7);
  } finally {
    releaseAutomation();
    server.stop();
  }
});

it.each([1, 16])(
  'keeps send and control replies independent of %i saturated history-read handlers across batches',
  async (capacity) => {
    const fake = createFakeStreamClient();
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let releaseReads!: () => void;
    const reads = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let activeReads = 0;
    const accepted: string[] = [];
    const server = new LoroStreamsMachineRpcServer({
      workspaceId: 'synthetic-workspace' as WorkspaceId,
      machineId: 'synthetic-machine' as MachineId,
      now: () => 1,
      maxConcurrentRequests: capacity,
      maxPendingRequests: capacity,
      logger: createSilentLogger(),
      streamClient: fake.streamClient,
      getMachineStatus: async () => {
        throw new Error('Unexpected status');
      },
      refreshMachineAcpCapabilities: async () => {
        throw new Error('Unexpected refresh');
      },
      historyRequestRejections: createHistoryRejectionStore(),
      resolveSessionHistoryOwnerSessionId: async (id) => id,
      authorizeSessionHistoryRead: async () => true,
      readSessionHistory: async ({ sessionId }) => {
        if (++activeReads === capacity) readStarted();
        await reads;
        return {
          type: 'session/history-read_response',
          sessionId,
          success: true,
          result: 120,
          historyCount: 120,
          historyRevision: 1,
        };
      },
      authorizeSessionHistoryWrite: async () => ({ expiresAt: Number.MAX_SAFE_INTEGER }),
      writeSessionHistory: async ({ sessionId, operation }) => {
        accepted.push('synthetic-input');
        return {
          type: 'session/history-write_response',
          sessionId,
          operation,
          success: true,
          result: { status: 'accepted', turnId: 'synthetic-input', active: true },
        };
      },
      pingMachine: async ({ requestId }) => ({
        type: 'machine/ping_response',
        machineId: 'synthetic-machine' as MachineId,
        requestId,
        success: true,
      }),
    });
    const base = {
      jsonrpc: '2.0',
      rpcVersion: '1',
      workspaceId: 'synthetic-workspace',
      machineId: 'synthetic-machine',
      replyTo: 'synthetic-replies',
      sentAt: 1,
      expiresAt: 30_001,
    };
    const read = async (id: string) => ({
      ...base,
      id,
      method: 'session/history-read',
      params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
        sessionId: 'synthetic-session',
        query: { kind: 'count' },
      }),
    });
    try {
      await server.start();
      fake.pushBatch({
        messages: await Promise.all(Array.from({ length: capacity }, (_, i) => read(`read-${i}`))),
        upToDate: true,
      });
      await started;
      fake.pushBatch({
        messages: [
          await read('queued-read'),
          {
            ...base,
            id: 'send',
            method: 'session/history-write',
            params: await encryptCodeCollabV2RpcPayload('synthetic-session', {
              sessionId: 'synthetic-session',
              operation: 'accept_input_and_dispatch',
              payload: {},
            }),
          },
          { ...base, id: 'ping', method: 'machine/ping', params: { requestId: 'synthetic-ping' } },
        ],
        upToDate: true,
      });
      await fake.waitForAppendedCount(3);
      expect(accepted).toEqual(['synthetic-input']);
      expect(fake.appended.map((reply) => (reply.value as { id: string }).id).sort()).toEqual([
        'ping',
        'queued-read',
        'send',
      ]);
      expect(
        fake.appended.find((reply) => (reply.value as { id: string }).id === 'queued-read')?.value
      ).toMatchObject({ error: { code: 'rpc_request_capacity_exceeded' } });
      releaseReads();
      await fake.waitForAppendedCount(capacity + 3);
    } finally {
      releaseReads();
      server.stop();
    }
  }
);

it('round trips Android commands and isolates unavailable and denied controls', async () => {
  const wire: unknown[] = [];
  const recipient = await createRpcSecretRecipient();
  const requests = createFakeStreamClient(),
    responses = createFakeStreamClient();
  const forward =
    (destination: ReturnType<typeof createFakeStreamClient>) =>
    async (_streamId: string, value: unknown) => {
      wire.push(value);
      destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
      return '1';
    };
  const server = new LoroStreamsMachineRpcServer({
    logger: createSilentLogger(),
    workspaceId: 'w' as WorkspaceId,
    machineId: 'm' as MachineId,
    streamClient: { ...requests.streamClient, appendJson: forward(responses) },
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    controlAndroidEmulator: async (params) => {
      if (params.proof.requestToken !== 'synthetic-preview-proof') throw new Error('Access denied');
      return {
        type: 'android-emulator/control_response',
        sessionId: params.sessionId,
        success: true,
        preview:
          params.command.action === 'start'
            ? {
                operationId: 'op',
                id: params.command.id,
                phase: 'ready',
                transport: 'remote',
                viewerUrl: 'https://viewer.example/?token=synthetic-viewer-secret',
              }
            : undefined,
      };
    },
  });
  const client = new LoroStreamsMachineRpcClient({
    workspaceId: 'w',
    machineId: 'm',
    streamClient: { ...responses.streamClient, appendJson: forward(requests) },
  });
  await server.start();
  try {
    const result = await client.requestAndroidEmulatorControl({
      sessionId: 's',
      requestedByUserId: 'u',
      command: { action: 'start', id: 'Pixel_8' },
      proof: previewProof,
      responseRecipient: recipient,
    });
    expect(result).toMatchObject({
      success: true,
      preview: {
        phase: 'ready',
        viewerUrl: 'https://viewer.example/?token=synthetic-viewer-secret',
        id: 'Pixel_8',
      },
    });
    expect(JSON.stringify(wire)).not.toContain('synthetic-viewer-secret');
    expect(JSON.stringify(wire)).not.toContain('https://viewer.example');
    expect(AndroidEmulatorRemoteResponseSchema.safeParse(result).success).toBe(false);
    const envelopeResponse = wire.find(
      (v): v is { result: unknown } => typeof v === 'object' && v !== null && 'result' in v
    );
    const envelope = AndroidEmulatorRemoteResponseSchema.parse(envelopeResponse?.result).preview
      ?.viewerUrlEnvelope;
    if (!envelope) throw Error('Missing encrypted viewer capability');
    const context = getAndroidEmulatorViewerSecretContext({
      workspaceId: 'w',
      machineId: 'm',
      sessionId: 's',
      requestId: previewProof.requestId,
    });
    await expect((await createRpcSecretRecipient()).decrypt(envelope, context)).rejects.toThrow();
    await expect(recipient.decrypt(envelope, context + 'other-request')).rejects.toThrow();

    const denied = await client.requestAndroidEmulatorControl({
      sessionId: 's',
      requestedByUserId: 'u',
      command: { action: 'list' },
      proof: { ...previewProof, requestToken: 'forged' },
      responseRecipient: recipient,
    });
    expect(denied).toMatchObject({ success: false, sessionId: 's', error: 'failed' });
  } finally {
    client.stop();
    server.stop();
  }
});

it('admits a session-only read proof without lending it to another session or write; revocation rechecks', async () => {
  const fake = createFakeStreamClient();
  let granted = true;
  const readIds: string[] = [],
    writeIds: string[] = [];
  const server = new LoroStreamsMachineRpcServer({
    workspaceId: 'synthetic-workspace' as WorkspaceId,
    machineId: 'synthetic-machine' as MachineId,
    now: () => 1,
    logger: createSilentLogger(),
    streamClient: fake.streamClient,
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
    historyRequestRejections: createHistoryRejectionStore(),
    resolveSessionHistoryOwnerSessionId: async (id) => id,
    authorizeSessionHistoryRead: async ({ sessionId, readProof }) =>
      granted && sessionId === 'shared-session' && readProof === 'synthetic-session-read-proof',
    readSessionHistory: async ({ sessionId }) => {
      readIds.push(sessionId);
      return {
        type: 'session/history-read_response',
        sessionId,
        success: true,
        result: ['readable-history'],
      };
    },
    authorizeSessionHistoryWrite: async () => null,
    writeSessionHistory: async ({ sessionId, operation }) => {
      writeIds.push(sessionId);
      return { type: 'session/history-write_response', sessionId, operation, success: true };
    },
  });
  const send = async (
    id: string,
    sessionId: string,
    write = false,
    proof: string | undefined = 'synthetic-session-read-proof'
  ) => {
    fake.pushBatch({
      messages: [
        {
          jsonrpc: '2.0',
          id,
          rpcVersion: '1',
          workspaceId: 'synthetic-workspace',
          machineId: 'synthetic-machine',
          replyTo: 'native-query',
          sentAt: 1,
          expiresAt: 100,
          method: write ? 'session/history-write' : 'session/history-read',
          params: await encryptCodeCollabV2RpcPayload(sessionId, {
            sessionId,
            ...(write ? { operation: 'append', payload: {} } : { query: { kind: 'count' } }),
            ...(proof ? { readProof: proof } : {}),
          }),
        },
      ],
      upToDate: true,
    });
  };
  await server.start();
  try {
    await send('read', 'shared-session');
    await fake.waitForAppendedCount(1);
    expect(readIds).toEqual(['shared-session']);
    await send('other', 'other-session');
    await fake.waitForAppendedCount(2);
    await send('write', 'shared-session', true, undefined);
    await fake.waitForAppendedCount(3);
    granted = false;
    await send('revoked', 'shared-session');
    await fake.waitForAppendedCount(4);
    expect(readIds).toEqual(['shared-session']);
    expect(writeIds).toEqual([]);
    const replies = fake.appended.map((x) => x.value as { id: string; error?: { code: string } });
    expect(replies.find((x) => x.id === 'other')?.error?.code).toBe('session_history_read_denied');
    expect(replies.find((x) => x.id === 'revoked')?.error?.code).toBe(
      'session_history_read_denied'
    );
    expect(replies.find((x) => x.id === 'write')?.error).toBeDefined();
  } finally {
    server.stop();
  }
});

it('rejects removed encrypted session/history-read feature queries', async () => {
  const server = new LoroStreamsMachineRpcServer({
    workspaceId: 'workspace' as WorkspaceId,
    machineId: 'machine' as MachineId,
    now: () => 1,
    logger: createSilentLogger(),
    getMachineStatus: vi.fn(),
    refreshMachineAcpCapabilities: vi.fn(),
  });
  try {
    await expect(
      server.readFeatureQuery(
        {
          method: 'session/history-read',
          machineId: 'machine',
          workspaceId: 'workspace',
          params: {
            sessionId: 'root' as SessionId,
            query: { kind: 'readChanges', checkpoint: 'previous' },
          },
        } as never,
        {
          requestId: 'synthetic',
          expiresAt: 1000,
          signal: new AbortController().signal,
          authority: { isCurrent: () => true, signal: new AbortController().signal },
        }
      )
    ).rejects.toThrow();
  } finally {
    server.stop();
  }
});

describe('rpc-secret (X-Wing) in ordinary workspaces', () => {
  const workspaceId = 'workspace-1' as WorkspaceId;
  const machineId = 'machine-1' as MachineId;
  const updatedMachine = { rpcSecretV2: 1 };
  const wire = () => {
    const requests = createFakeStreamClient();
    const responses = createFakeStreamClient();
    const sent: Array<{ method?: string; params?: unknown }> = [];
    const replies: unknown[] = [];
    const forward =
      (destination: ReturnType<typeof createFakeStreamClient>, log: unknown[]) =>
      async (_streamId: string, value: unknown) => {
        log.push(value);
        destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
        return '1';
      };
    return {
      sent,
      replies,
      serverStream: { ...requests.streamClient, appendJson: forward(responses, replies) },
      clientStream: {
        ...responses.streamClient,
        appendJson: forward(requests, sent as unknown[]),
      },
    };
  };

  afterEach(() => setXWingHpkeWasmEnabled(true));

  const cases = [
    { name: 'updated client and machine', caps: updatedMachine, wasm: true, v: 2 },
  ] as const;

  it('carries an Agent change and its outcome sealed, and repeats it when the answer is lost', async () => {
    const { sent, replies, serverStream, clientStream } = wire();
    const operation = {
      action: 'save' as const,
      operationId: '00000000-0000-4000-8000-000000000001',
      expectedRevision: null,
      config: {
        id: 'agent-1',
        machineId,
        name: 'Synthetic Agent',
        cliType: 'builtin' as const,
        agentType: 'claude',
        env: { ANTHROPIC_API_KEY: 'synthetic-key-never-valid' },
      },
    };
    const applied: unknown[] = [];
    const deps = {
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
    };
    const server = new LoroStreamsMachineRpcServer({
      ...deps,
      controlAgentConfig: async (received) => {
        applied.push(received);
        if (applied.length === 1) throw new Error('synthetic-key-never-valid');
        return { ok: true, id: 'agent-1', revision: 1 };
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      expect(await client.requestMachineAgentConfig(operation)).toEqual({
        ok: true,
        id: 'agent-1',
        revision: 1,
      });
      expect(applied).toEqual([operation, operation]);
      const all = JSON.stringify([sent, replies]);
      expect(all).toContain('machine/agent-config');
      expect(all).not.toContain('synthetic-key-never-valid');
      expect(all).not.toContain('Synthetic Agent');
    } finally {
      client.stop();
      server.stop();
    }
  });

  it.each(cases)('Sorbet control round-trips both directions: $name', async (scenario) => {
    setXWingHpkeWasmEnabled(scenario.wasm);
    const { sent, replies, serverStream, clientStream } = wire();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      controlSorbet: async (operation) => ({ echoed: operation.method }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      const requestId = crypto.randomUUID();
      const prepared = await client.requestMachineSorbetControl({
        action: 'prepare',
        requestId,
        rpcSecretVersion: 2 as const,
      });
      if (prepared?.action !== 'prepare') throw new Error('not prepared');
      expect(prepared.operationPublicKey.type).toBe('rpc-secret-public-key-v2');
      const context = JSON.stringify([
        'machine/sorbet-control',
        workspaceId,
        machineId,
        requestId,
        prepared.runtimeNonce,
      ]);
      const responseRecipient = await createRpcSecretRecipient();
      const executed = await client.requestMachineSorbetControl({
        action: 'execute',
        requestId,
        runtimeNonce: prepared.runtimeNonce,
        operationEnvelope: await encryptRpcSecret(
          prepared.operationPublicKey,
          JSON.stringify({ method: 'sorbet/credentials-list', params: {} }),
          context
        ),
        responseKey: responseRecipient.publicKey,
      });
      if (executed?.action !== 'execute') throw new Error('not executed');
      expect(JSON.parse(await responseRecipient.decrypt(executed.resultEnvelope, context))).toEqual(
        { result: { echoed: 'sorbet/credentials-list' } }
      );

      const all = JSON.stringify([sent, replies]);
      expect(all).not.toContain('rpc-secret-public-key-v1');
      expect(all).not.toContain('rpc-secret-envelope-v1');
    } finally {
      client.stop();
      server.stop();
    }
  });

  it('Git host control prepares, executes and returns the sealed result', async () => {
    const { sent, replies, serverStream, clientStream } = wire();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      controlGitHost: async (operation) => ({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [],
        ...(operation.action === 'list' ? {} : { error: 'unexpected' }),
      }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      const requestId = crypto.randomUUID();
      const prepared = await client.requestMachineGitHostControl({
        action: 'prepare',
        requestId,
        rpcSecretVersion: 2 as const,
      });
      if (prepared?.success !== true || prepared.action !== 'prepare') {
        throw new Error('not prepared');
      }
      const context = JSON.stringify([
        'machine/git-host-control',
        workspaceId,
        machineId,
        requestId,
        prepared.runtimeNonce,
      ]);
      const responseRecipient = await createRpcSecretRecipient();
      const executed = await client.requestMachineGitHostControl({
        action: 'execute',
        requestId,
        runtimeNonce: prepared.runtimeNonce,
        operationEnvelope: await encryptRpcSecret(
          prepared.operationPublicKey,
          JSON.stringify({ action: 'list' }),
          context
        ),
        responseKey: responseRecipient.publicKey,
      });
      if (executed?.success !== true || executed.action !== 'execute') {
        throw new Error('not executed');
      }
      expect(JSON.parse(await responseRecipient.decrypt(executed.resultEnvelope, context))).toEqual(
        { result: { type: 'machine/git-host-control', ok: true, hosts: [] } }
      );
      expect(JSON.stringify([sent, replies])).not.toContain('"action":"list"');
    } finally {
      client.stop();
      server.stop();
    }
  });

  it('Bot triggers control seals secrets, verifies Ed25519 owner proofs, and rejects non-owners, tampering, and replay', async () => {
    const { sent, replies, serverStream, clientStream } = wire();
    const fixedNow = 1_750_000_000_000;
    const ownerUserId = 'user-machine-owner';
    const colleagueUserId = 'user-shared-member';
    const issuedGrants = new Map<
      string,
      {
        subjectUserId: string;
        callerDeviceId: string;
        authGeneration: string;
        popPublicKey: string;
        expiresAt: number;
      }
    >();
    let allowAuthorize = true;

    const makeIdentityIssuer =
      (subjectUserId: string) =>
      async (input: { workspaceId: string; callerDeviceId: string; popPublicKey: string }) => {
        const authGeneration = crypto.randomUUID();
        const expiresAt = fixedNow + 600_000;
        const payload = Buffer.from(
          JSON.stringify({
            workspaceId: input.workspaceId,
            subjectUserId,
            callerDeviceId: input.callerDeviceId,
            authGeneration,
            popPublicKey: input.popPublicKey,
            expiresAt,
          }),
          'utf8'
        ).toString('base64url');
        const grantToken = `rpc-identity-v1.${payload}.${'A'.repeat(43)}`;
        issuedGrants.set(grantToken, {
          subjectUserId,
          callerDeviceId: input.callerDeviceId,
          authGeneration,
          popPublicKey: input.popPublicKey,
          expiresAt,
        });
        return { callerDeviceId: input.callerDeviceId, authGeneration, grantToken, expiresAt };
      };

    const authorize = async (req: {
      workspaceId: string;
      machineId: string;
      callerDeviceId: string;
      authGeneration: string;
      grantToken: string;
    }) => {
      if (!allowAuthorize) return null;
      const grant = issuedGrants.get(req.grantToken);
      if (
        !grant ||
        req.workspaceId !== workspaceId ||
        req.machineId !== machineId ||
        req.callerDeviceId !== grant.callerDeviceId ||
        req.authGeneration !== grant.authGeneration
      ) {
        return null;
      }
      return {
        allowed: true,
        subjectUserId: grant.subjectUserId,
        callerDeviceId: grant.callerDeviceId,
        authGeneration: grant.authGeneration,
        popPublicKey: grant.popPublicKey,
        replyKey: Buffer.alloc(32, 7).toString('base64url'),
        expiresAt: grant.expiresAt,
      };
    };

    const receivedActions: Array<{ sessionId: string; kind: string; actor: string }> = [];
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      now: () => fixedNow,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      controlBotTriggers: async (operation, meta) => {
        const verified = await verifyBotTriggersOwnerProof({
          workspaceId,
          machineId,
          expectedOwnerUserId: ownerUserId,
          requestId: meta.requestId,
          runtimeNonce: meta.runtimeNonce,
          ownerSessionId: operation.sessionId,
          operation,
          authorize,
          signal: meta.signal,
          now: () => fixedNow,
        });
        if (!verified.ok) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: operation.sessionId,
            ok: false,
            error: verified.error,
          };
        }
        receivedActions.push({
          sessionId: operation.sessionId,
          kind: operation.action.kind,
          actor: verified.subjectUserId,
        });
        return {
          type: 'session/bot-triggers_response',
          sessionId: operation.sessionId,
          ok: true,
          connectionId: 'conn_feishu_1',
        };
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      now: () => fixedNow,
      streamClient: clientStream,
    });
    const abort = new AbortController();
    const ownerSigner = createBotTriggersOwnerProofSigner({
      workspaceId,
      signal: abort.signal,
      getLoginToken: () => 'login-owner',
      issueIdentity: makeIdentityIssuer(ownerUserId),
      now: () => fixedNow,
    });
    const colleagueSigner = createBotTriggersOwnerProofSigner({
      workspaceId,
      signal: abort.signal,
      getLoginToken: () => 'login-colleague',
      issueIdentity: makeIdentityIssuer(colleagueUserId),
      now: () => fixedNow,
    });

    const executeRaw = async (
      buildPayload: (ctx: {
        requestId: string;
        runtimeNonce: string;
      }) => Promise<unknown>
    ) => {
      const requestId = crypto.randomUUID();
      const prepared = await client.requestMachineBotTriggers({
        action: 'prepare',
        requestId,
        rpcSecretVersion: 2 as const,
      });
      if (prepared?.success !== true || prepared.action !== 'prepare') {
        throw new Error('not prepared');
      }
      const context = JSON.stringify([
        'machine/bot-triggers',
        workspaceId,
        machineId,
        requestId,
        prepared.runtimeNonce,
      ]);
      const responseRecipient = await createRpcSecretRecipient();
      try {
        const operationEnvelope = await encryptRpcSecret(
          prepared.operationPublicKey,
          JSON.stringify(
            await buildPayload({ requestId, runtimeNonce: prepared.runtimeNonce })
          ),
          context
        );
        const executed = await client.requestMachineBotTriggers({
          action: 'execute',
          requestId,
          runtimeNonce: prepared.runtimeNonce,
          operationEnvelope,
          responseKey: responseRecipient.publicKey,
        });
        if (executed?.success !== true || executed.action !== 'execute') {
          return { executed, requestId, runtimeNonce: prepared.runtimeNonce, operationEnvelope };
        }
        const decrypted = JSON.parse(
          await responseRecipient.decrypt(executed.resultEnvelope, context)
        ) as { result: unknown };
        return {
          executed,
          result: decrypted.result,
          requestId,
          runtimeNonce: prepared.runtimeNonce,
          operationEnvelope,
        };
      } finally {
        responseRecipient.dispose();
      }
    };

    await server.start();
    try {
      const secretValue = 'feishu-super-secret-value-never-plaintext';
      const upsertOp = {
        sessionId: 'bot-remote-1' as SessionId,
        action: {
          kind: 'connection_upsert' as const,
          payload: {
            enabled: true,
            config: {
              pluginId: 'feishu',
              settings: { domain: 'feishu', appId: 'cli_remote_001' },
              channel: {
                enableDm: true,
                enableGroupAt: false,
                replyToMessage: true,
                accessPolicy: 'owner_only' as const,
                groupSessionScope: 'per_chat' as const,
                allowedGroupIds: [],
              },
            },
            secrets: { appSecret: secretValue },
          },
        },
      };

      // 1. Valid owner proof succeeds and keeps secrets + grant tokens sealed off the wire.
      let ownerGrantToken = '';
      const okCall = await executeRaw(async ({ requestId, runtimeNonce }) => {
        const ownerProof = await ownerSigner({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          operation: upsertOp,
        });
        ownerGrantToken = ownerProof!.grantToken;
        return { ...upsertOp, ownerProof };
      });
      expect(okCall.result).toMatchObject({
        type: 'session/bot-triggers_response',
        sessionId: 'bot-remote-1',
        ok: true,
        connectionId: 'conn_feishu_1',
      });
      const wireTranscript = JSON.stringify([sent, replies]);
      expect(wireTranscript).not.toContain(secretValue);
      expect(wireTranscript).not.toContain('conn_feishu_1');
      expect(wireTranscript).not.toContain(ownerGrantToken);

      // 2. Shared-workspace non-owner proof is rejected without dispatching.
      const colleagueCall = await executeRaw(async ({ requestId, runtimeNonce }) => ({
        ...upsertOp,
        ownerProof: await colleagueSigner({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          operation: upsertOp,
        }),
      }));
      expect(colleagueCall.result).toMatchObject({
        type: 'session/bot-triggers_response',
        ok: false,
        error: expect.stringMatching(/Only the Bot owner/i),
      });

      // 3. Missing ownerProof is rejected at schema validation.
      const missingProofCall = await executeRaw(async () => upsertOp);
      expect(missingProofCall.executed).toMatchObject({
        type: 'machine/bot-triggers_response',
        success: false,
      });

      // 4. Operation tampering after signing (intentDigest mismatch) is rejected.
      const tamperedIntentCall = await executeRaw(async ({ requestId, runtimeNonce }) => ({
        ...upsertOp,
        ownerProof: await ownerSigner({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          operation: { sessionId: 'bot-remote-1' as SessionId, action: { kind: 'status' } },
        }),
      }));
      expect(tamperedIntentCall.result).toMatchObject({
        type: 'session/bot-triggers_response',
        ok: false,
        error: expect.stringMatching(/Only the Bot owner/i),
      });

      // 5. Backend online authorization refusal fails closed.
      allowAuthorize = false;
      const refusedAuthCall = await executeRaw(async ({ requestId, runtimeNonce }) => ({
        ...upsertOp,
        ownerProof: await ownerSigner({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          operation: upsertOp,
        }),
      }));
      allowAuthorize = true;
      expect(refusedAuthCall.result).toMatchObject({
        type: 'session/bot-triggers_response',
        ok: false,
        error: expect.stringMatching(/Only the Bot owner/i),
      });

      // 6. Single-use recipient: replaying the consumed execute envelope fails closed.
      const replayRecipient = await createRpcSecretRecipient();
      const replayed = await client.requestMachineBotTriggers({
        action: 'execute',
        requestId: okCall.requestId,
        runtimeNonce: okCall.runtimeNonce,
        operationEnvelope: okCall.operationEnvelope,
        responseKey: replayRecipient.publicKey,
      });
      replayRecipient.dispose();
      expect(replayed).toMatchObject({ type: 'machine/bot-triggers_response', success: false });

      // 7. Wrong runtimeNonce / AAD tamper on execute is refused without invoking handler.
      const tamperReqId = crypto.randomUUID();
      const tamperPrepared = await client.requestMachineBotTriggers({
        action: 'prepare',
        requestId: tamperReqId,
        rpcSecretVersion: 2 as const,
      });
      if (tamperPrepared?.success !== true || tamperPrepared.action !== 'prepare') {
        throw new Error('not prepared');
      }
      const tamperRespRecipient = await createRpcSecretRecipient();
      const tampered = await client.requestMachineBotTriggers({
        action: 'execute',
        requestId: tamperReqId,
        runtimeNonce: crypto.randomUUID(),
        operationEnvelope: await encryptRpcSecret(
          tamperPrepared.operationPublicKey,
          JSON.stringify({ sessionId: 'bot-remote-1', action: { kind: 'status' } }),
          JSON.stringify([
            'machine/bot-triggers',
            workspaceId,
            machineId,
            tamperReqId,
            tamperPrepared.runtimeNonce,
          ])
        ),
        responseKey: tamperRespRecipient.publicKey,
      });
      tamperRespRecipient.dispose();
      expect(tampered).toMatchObject({ type: 'machine/bot-triggers_response', success: false });
      expect(receivedActions).toEqual([
        { sessionId: 'bot-remote-1', kind: 'connection_upsert', actor: ownerUserId },
      ]);
    } finally {
      abort.abort();
      client.stop();
      server.stop();
    }
  });

  it('Git host control keeps the machine error readable when the machine refuses it', async () => {
    const { serverStream, clientStream } = wire();
    // An encrypted-workspace daemon has no ordinary Git host handler.
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      await expect(
        client.requestMachineGitHostControl({
          action: 'prepare',
          requestId: crypto.randomUUID(),
          rpcSecretVersion: 2 as const,
        })
      ).resolves.toEqual({
        type: 'machine/git-host-control_response',
        machineId,
        success: false,
        error: 'internal_error',
        message: 'Git host remote control unavailable.',
      });
    } finally {
      client.stop();
      server.stop();
    }
  });

  it('Git host control reports a missing request stream as an unavailable machine', async () => {
    const { clientStream } = wire();
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: {
        ...clientStream,
        // A cloud machine asleep past the stream's retention has no request stream.
        appendJson: async () => {
          throw new LoroStreamsGatewayError('stream not found', 404);
        },
      },
    });
    try {
      await expect(
        client.requestMachineSorbetControl({
          action: 'prepare',
          requestId: crypto.randomUUID(),
          rpcSecretVersion: 2 as const,
        })
      ).resolves.toMatchObject({ success: false, error: 'machine_rpc_unavailable' });
      await expect(
        client.requestMachineGitHostControl({
          action: 'prepare',
          requestId: crypto.randomUUID(),
          rpcSecretVersion: 2 as const,
        })
      ).resolves.toEqual({
        type: 'machine/git-host-control_response',
        machineId,
        success: false,
        error: 'machine_rpc_unavailable',
        message: 'Machine RPC request stream is missing; the CLI is not accepting RPC requests.',
      });
    } finally {
      client.stop();
    }
  });

  it.each([{ name: 'v2 envelope', caps: updatedMachine, wasm: true, v: 2 as const }])(
    'Sorbet control delivers large remote model catalogs (>30 KB) without dropping the reply: $name',
    async (scenario) => {
      setXWingHpkeWasmEnabled(scenario.wasm);
      const largeModels = Array.from({ length: 240 }, (_, index) => ({
        selector: `gateway/enterprise-model-${index}`,
        providerId: 'gateway',
        modelId: `enterprise-model-${index}`,
        displayName: `Enterprise Reasoning Model ${index} (200K Context Window)`,
      }));
      const { serverStream, clientStream } = wire();
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        controlSorbet: async () => ({
          type: 'sorbet/models-list',
          models: largeModels,
        }),
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        const requestId = crypto.randomUUID();
        const prepared = await client.requestMachineSorbetControl({
          action: 'prepare',
          requestId,
          rpcSecretVersion: 2 as const,
        });
        if (prepared?.action !== 'prepare') throw new Error('not prepared');
        const context = JSON.stringify([
          'machine/sorbet-control',
          workspaceId,
          machineId,
          requestId,
          prepared.runtimeNonce,
        ]);
        const responseRecipient = await createRpcSecretRecipient();
        const executed = await client.requestMachineSorbetControl({
          action: 'execute',
          requestId,
          runtimeNonce: prepared.runtimeNonce,
          operationEnvelope: await encryptRpcSecret(
            prepared.operationPublicKey,
            JSON.stringify({ method: 'sorbet/models-list', params: { configId } }),
            context
          ),
          responseKey: responseRecipient.publicKey,
        });
        if (executed?.action !== 'execute') throw new Error('not executed');
        expect(JSON.stringify(executed.resultEnvelope).length).toBeGreaterThan(36_000);
        const { SorbetRemoteResultEnvelopeSchema } = await import('@lody/shared/local-machine-rpc');
        const decrypted = JSON.parse(
          await responseRecipient.decrypt(
            executed.resultEnvelope,
            context,
            SorbetRemoteResultEnvelopeSchema
          )
        );
        expect(decrypted).toEqual({
          result: {
            type: 'sorbet/models-list',
            models: largeModels,
          },
        });
      } finally {
        client.stop();
        server.stop();
      }
    }
  );

  it.each(cases)(
    'ACP authorization code reaches the machine (request direction): $name',
    async (scenario) => {
      setXWingHpkeWasmEnabled(scenario.wasm);
      const { sent, serverStream, clientStream } = wire();
      let releaseStart: () => void = () => {};
      const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
      let submitted: (code: string | undefined) => void = () => {};
      const submittedCode = new Promise<string | undefined>((resolve) => (submitted = resolve));
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        authenticateMachineAcp: async (args): Promise<MachineAcpAuthenticateResponse> => {
          const response = {
            type: 'machine/acp-authenticate_response' as const,
            machineId,
            requestId: args.requestId,
            agentType: 'claude' as const,
            success: true as const,
          };
          if (args.action === 'start') {
            args.onProgress?.({
              type: 'machine/acp-authentication-progress',
              machineId,
              requestId: 'auth-1',
              agentType: 'claude',
              status: 'authorization',
              authorizationUrl: 'https://provider.example/authorize',
              acceptsAuthorizationCode: true,
            });
            await startGate;
            return { ...response, disposition: 'authenticated' };
          }
          submitted(args.action === 'submit-code' ? args.authorizationCode : undefined);
          return { ...response, disposition: 'input-accepted' };
        },
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        let advertised: (value: unknown) => void = () => {};
        const keyAdvertised = new Promise((resolve) => (advertised = resolve));
        const started = client.requestMachineAcpAuthenticate({
          requestId: 'auth-1',
          action: 'start',
          configId,
          onProgress: (progress) => advertised(progress.authorizationCodePublicKey),
        });
        const key = (await keyAdvertised) as { type: string };
        expect(key.type).toBe('rpc-secret-public-key-v2');
        await client.requestMachineAcpAuthenticate({
          requestId: 'auth-1-code',
          action: 'submit-code',
          authenticationRequestId: 'auth-1',
          authorizationCode: 'browser-returned-code',
        });
        await expect(submittedCode).resolves.toBe('browser-returned-code');
        releaseStart();
        await started;
        const start = sent.find((request) => request.method === 'machine/acp-authenticate');
        expect(start?.params).toEqual({
          requestId: 'auth-1',
          action: 'start',
          configId,
          rpcSecretVersion: 2,
        });
        expect(JSON.stringify(sent)).not.toContain('browser-returned-code');
        expect(JSON.stringify(sent)).toContain('rpc-secret-envelope-v2');
      } finally {
        releaseStart();
        client.stop();
        server.stop();
      }
    }
  );

  it.each(cases)(
    'automation results return to the caller key (response direction): $name',
    async (scenario) => {
      setXWingHpkeWasmEnabled(scenario.wasm);
      const { sent, serverStream, clientStream } = wire();
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        resolveSessionHistoryOwnerSessionId: async (id) => id,
        controlAutomation: async (params) => ({
          type: 'session/automation-control_response',
          sessionId: params.sessionId,
          success: true,
          result: { type: 'settings', settings: { recoverCapacity: true } },
        }),
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        const responseRecipient = await createRpcSecretRecipient();
        expect(
          await client.requestSessionAutomationControl({
            sessionId: 'session-1',
            ownerSessionId: 'session-1',
            requesterUserId: 'user-1',
            operation: { type: 'settings' },
            proof: previewProof,
            responseRecipient,
          })
        ).toMatchObject({ success: true, result: { type: 'settings' } });
        const payload = await decryptCodeCollabV2RpcPayload(
          sent[0]!.params as CodeCollabV2RpcContentEnvelope,
          'session-1'
        );
        expect((payload as { responseKey: { type: string } }).responseKey.type).toBe(
          'rpc-secret-public-key-v2'
        );
      } finally {
        client.stop();
        server.stop();
      }
    }
  );

  it.each(cases)(
    'simulator and emulator viewer URLs return to the caller key: $name',
    async (scenario) => {
      setXWingHpkeWasmEnabled(scenario.wasm);
      const { sent, replies, serverStream, clientStream } = wire();
      const viewerUrl = 'https://viewer.example/?token=synthetic-viewer-secret';
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        controlIosSimulator: async (params) => ({
          type: 'ios-simulator/control_response',
          sessionId: params.sessionId,
          success: true,
          preview: {
            operationId: 'op',
            udid: '5519cb11-71c9-46d9-aeff-73c96f1104e0',
            phase: 'ready',
            transport: 'remote',
            viewerUrl,
          },
        }),
        controlAndroidEmulator: async (params) => ({
          type: 'android-emulator/control_response',
          sessionId: params.sessionId,
          success: true,
          preview: {
            operationId: 'op',
            id: 'Pixel_8',
            phase: 'ready',
            transport: 'remote',
            viewerUrl,
          },
        }),
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        const ios = await createRpcSecretRecipient();
        expect(
          await client.requestIosSimulatorControl({
            sessionId: 'session-1',
            requestedByUserId: 'user-1',
            command: { action: 'start', udid: '5519cb11-71c9-46d9-aeff-73c96f1104e0' },
            proof: previewProof,
            responseRecipient: ios,
          })
        ).toMatchObject({ preview: { phase: 'ready', viewerUrl } });
        const android = await createRpcSecretRecipient();
        expect(
          await client.requestAndroidEmulatorControl({
            sessionId: 'session-1',
            requestedByUserId: 'user-1',
            command: { action: 'start', id: 'Pixel_8' },
            proof: previewProof,
            responseRecipient: android,
          })
        ).toMatchObject({ preview: { phase: 'ready', viewerUrl } });
        const all = JSON.stringify([sent, replies]);
        expect(all).not.toContain('synthetic-viewer-secret');
        for (const request of sent)
          expect((request.params as { responseKey: { type: string } }).responseKey.type).toBe(
            'rpc-secret-public-key-v2'
          );
        expect(all).toContain('rpc-secret-envelope-v2');
        expect(all).not.toContain('rpc-secret-envelope-v1');
      } finally {
        client.stop();
        server.stop();
      }
    }
  );

  it.each(cases)(
    'ACP authentication input reaches the machine (request direction): $name',
    async (scenario) => {
      setXWingHpkeWasmEnabled(scenario.wasm);
      const { sent, serverStream, clientStream } = wire();
      let releaseStart: () => void = () => {};
      const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
      let submitted: (input: string | undefined) => void = () => {};
      const submittedInput = new Promise<string | undefined>((resolve) => (submitted = resolve));
      const input = JSON.stringify({
        action: 'accept',
        content: { code: 'synthetic-form-secret' },
      });
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        authenticateMachineAcp: async (args): Promise<MachineAcpAuthenticateResponse> => {
          const response = {
            type: 'machine/acp-authenticate_response' as const,
            machineId,
            requestId: args.requestId,
            agentType: 'custom-agent',
            success: true as const,
          };
          if (args.action === 'start') {
            args.onProgress?.({
              type: 'machine/acp-authentication-progress',
              machineId,
              requestId: 'auth-2',
              agentType: 'custom-agent',
              status: 'input-required',
              interactionId: 'form-1',
              message: 'Complete sign-in',
              form: { fields: [{ id: 'code', type: 'secret', label: 'Code', required: true }] },
            });
            await startGate;
            return { ...response, disposition: 'authenticated' };
          }
          submitted(args.action === 'submit-input' ? args.authenticationInput : undefined);
          return { ...response, disposition: 'input-accepted' };
        },
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        let advertised: (value: unknown) => void = () => {};
        const keyAdvertised = new Promise((resolve) => (advertised = resolve));
        const started = client.requestMachineAcpAuthenticate({
          requestId: 'auth-2',
          action: 'start',
          configId,
          onProgress: (progress) => advertised(progress.authenticationInputPublicKey),
        });
        const key = (await keyAdvertised) as { type: string };
        expect(key.type).toBe('rpc-secret-public-key-v2');
        await client.requestMachineAcpAuthenticate({
          requestId: 'auth-2-input',
          action: 'submit-input',
          authenticationRequestId: 'auth-2',
          interactionId: 'form-1',
          authenticationInput: input,
        });
        await expect(submittedInput).resolves.toBe(input);
        releaseStart();
        await started;
        expect(JSON.stringify(sent)).not.toContain('synthetic-form-secret');
        expect(JSON.stringify(sent)).toContain('rpc-secret-envelope-v2');
      } finally {
        releaseStart();
        client.stop();
        server.stop();
      }
    }
  );

  it('Sorbet results up to 12,272 plaintext bytes fit in the sealed envelope', async () => {
    {
      const { serverStream, clientStream } = wire();
      const padding = 'x'.repeat(12_272 - JSON.stringify({ result: { echoed: '' } }).length);
      const server = new LoroStreamsMachineRpcServer({
        logger: createSilentLogger(),
        workspaceId,
        machineId,
        streamClient: serverStream,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        controlSorbet: async () => ({ echoed: padding }),
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: clientStream,
      });
      await server.start();
      try {
        const requestId = crypto.randomUUID();
        const prepared = await client.requestMachineSorbetControl({
          action: 'prepare',
          requestId,
          rpcSecretVersion: 2 as const,
        });
        if (prepared?.action !== 'prepare') throw new Error('not prepared');
        const context = JSON.stringify([
          'machine/sorbet-control',
          workspaceId,
          machineId,
          requestId,
          prepared.runtimeNonce,
        ]);
        const responseRecipient = await createRpcSecretRecipient();
        const executed = await client.requestMachineSorbetControl({
          action: 'execute',
          requestId,
          runtimeNonce: prepared.runtimeNonce,
          operationEnvelope: await encryptRpcSecret(
            prepared.operationPublicKey,
            JSON.stringify({ method: 'sorbet/credentials-list', params: {} }),
            context
          ),
          responseKey: responseRecipient.publicKey,
        });
        if (executed?.action !== 'execute') throw new Error('not executed');
        const plaintext = await responseRecipient.decrypt(executed.resultEnvelope, context);
        expect(new TextEncoder().encode(plaintext).byteLength).toBe(12_272);
        expect(JSON.parse(plaintext)).toEqual({ result: { echoed: padding } });
      } finally {
        client.stop();
        server.stop();
      }
    }
  });

  it('a recipient opens only its own key and context', async () => {
    const recipient = await createRpcSecretRecipient();
    const other = await createRpcSecretRecipient();
    const sealed = await encryptRpcSecret(recipient.publicKey, 'viewer-url', 'context-a');
    expect(sealed.type).toBe('rpc-secret-envelope-v2');
    await expect(recipient.decrypt(sealed, 'context-a')).resolves.toBe('viewer-url');
    await expect(recipient.decrypt(sealed, 'context-b')).rejects.toThrow();
    await expect(other.decrypt(sealed, 'context-a')).rejects.toThrow();
    await expect(
      recipient.decrypt({ ...sealed, keyId: other.publicKey.keyId }, 'context-a')
    ).rejects.toThrow();
    const disposable = await createRpcSecretRecipient();
    const before = await encryptRpcSecret(disposable.publicKey, 'viewer-url', 'context-a');
    disposable.dispose();
    await expect(disposable.decrypt(before, 'context-a')).rejects.toThrow('disposed');
    setXWingHpkeWasmEnabled(false);
    await expect(createRpcSecretRecipient()).rejects.toThrow('e2ee_wasm_unavailable');
    await expect(encryptRpcSecret(recipient.publicKey, 'viewer-url', 'context-a')).rejects.toThrow(
      'e2ee_wasm_unavailable'
    );
  });

  it('a peer without rpcSecretV2 gets an update error and never a P-256 exchange', async () => {
    await expect(requireRpcSecretPeer({})).rejects.toThrow(
      /rpc_secret_peer_unsupported.*Update Lody/
    );
    await expect(requireRpcSecretPeer(undefined)).rejects.toThrow('Update Lody');
    await expect(requireRpcSecretPeer(updatedMachine)).resolves.toBeUndefined();
    setXWingHpkeWasmEnabled(false);
    await expect(requireRpcSecretPeer(updatedMachine)).rejects.toThrow('e2ee_wasm_unavailable');
  });

  it('a machine refuses a prepare from a client that does not send rpcSecretVersion 2', async () => {
    const { serverStream, clientStream } = wire();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      controlSorbet: async () => ({}),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      const refused = await client.requestMachineSorbetControl({
        action: 'prepare',
        requestId: crypto.randomUUID(),
      } as never);
      expect(refused).toMatchObject({
        success: false,
        message: expect.stringContaining('Update Lody on that machine'),
      });
    } finally {
      client.stop();
      server.stop();
    }
  });
});

describe('Code Collab on-demand queries, rootId forwarding, and O(1) envelope measurement', () => {
  const workspaceId = 'workspace-1' as WorkspaceId;
  const machineId = 'machine-1' as MachineId;

  const wirePair = () => {
    const requests = createFakeStreamClient();
    const responses = createFakeStreamClient();
    const sent: Array<{ method?: string; params?: unknown }> = [];
    const replies: unknown[] = [];
    const forward =
      (destination: ReturnType<typeof createFakeStreamClient>, log: unknown[]) =>
      async (_streamId: string, value: unknown) => {
        log.push(value);
        destination.pushBatch({ messages: [value], nextOffset: '1', upToDate: true });
        return '1';
      };
    return {
      sent,
      replies,
      serverStream: { ...requests.streamClient, appendJson: forward(responses, replies) },
      clientStream: {
        ...responses.streamClient,
        appendJson: forward(requests, sent as unknown[]),
      },
    };
  };

  it('matches exact serialized encrypted envelope byte length in O(1) across payload sizes', async () => {
    const ownerSessionId = 'session-owner' as SessionId;
    const measure = createEncryptedCodeCollabV2RpcResponseMeasurer({
      id: 'req-measure-1',
      method: 'code-collab/open-diff-manifest',
      rpcVersion: '1',
      machineId,
      ownerSessionId,
    });
    const samples: unknown[] = [
      { status: 'ok', entries: [], nextCursor: null },
      { status: 'ok', text: 'hello 中文 🚀', count: 42 },
      { status: 'ok', data: 'a'.repeat(1), pad: '' },
      { status: 'ok', data: 'a'.repeat(2), pad: '' },
      { status: 'ok', data: 'a'.repeat(3), pad: '' },
      { status: 'ok', data: '合成数据'.repeat(4096) },
    ];
    for (const payload of samples) {
      const envelope = await encryptCodeCollabV2RpcPayload(ownerSessionId, payload);
      const actualBytes = new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-measure-1',
          method: 'code-collab/open-diff-manifest',
          rpcVersion: '1',
          machineId,
          result: envelope,
        })
      ).byteLength;
      expect(measure(payload)).toBe(actualBytes);
    }
  });

  it('encrypts on-demand query RPC payloads on the wire and enforces owner authorization', async () => {
    const { sent, replies, serverStream, clientStream } = wirePair();
    const server = new LoroStreamsMachineRpcServer({
      logger: createSilentLogger(),
      workspaceId,
      machineId,
      streamClient: serverStream,
      getMachineStatus: vi.fn(),
      refreshMachineAcpCapabilities: vi.fn(),
      resolveCodeCollabOwnerSessionId: async () => 'session-parent' as SessionId,
      searchCodeCollabFiles: async () => ({
        status: 'ok',
        paths: ['secret/alpha.ts'],
        truncated: false,
      }),
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: clientStream,
    });
    await server.start();
    try {
      const search = await client.requestCodeCollabSearchFiles({
        sessionId: 'child',
        ownerSessionId: 'session-parent' as SessionId,
        rootId: 'member:docs',
        query: 'alpha',
        limit: 20,
      });
      expect(search).toEqual({ status: 'ok', paths: ['secret/alpha.ts'], truncated: false });
      expect(JSON.stringify([sent, replies])).not.toContain('secret/alpha.ts');

      const denied = await client.requestCodeCollabSearchFiles({
        sessionId: 'child',
        ownerSessionId: 'wrong-owner' as SessionId,
        query: 'alpha',
      });
      expect(denied).toMatchObject({ status: 'error', code: 'permission_denied' });
    } finally {
      client.stop();
      server.stop();
    }
  });
});
