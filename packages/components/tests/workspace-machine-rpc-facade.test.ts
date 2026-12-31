import { createStore, type PlatformSessionState, type SessionAccessPort } from '@lody/platform';
import { createStreamsCodeCollabV3ReadAdapter } from '../src/providers/streams-code-collab-v3-adapter';
import { createAppServerPlaintextRpcClient } from '../src/providers/app-server-plaintext-rpc-client';
import { acquireSessionAccessStore } from '../src/lib/session-access-store';
import { cloudOperations } from '../src/lib/cloud-api-operations';
import {
  LoroStreamsMachineRpcClient,
  decryptCodeCollabV2RpcPayload,
  encryptCodeCollabV2RpcPayload,
  type LoroJsonStreamBatch,
} from '@lody/loro-streams-rpc';
import {
  buildCodeCollabV3PopSigningInput,
  type CodeCollabV3StreamsRequestProof,
} from '@lody/shared/code-collab-v3';
import { computeCodeCollabV3IntentDigest } from '@lody/loro-streams-rpc';
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRpcSecretRecipient, encryptRpcSecret } from '@lody/loro-streams-rpc';
import {
  agentConfigExchangeContext,
  AgentConfigExchangeParamsSchema,
  AgentConfigSecretEnvelopeSchema,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  RpcSecretPublicKeyV2Schema,
  type MachineId,
  type MachineProtocolCapabilities,
  type McpServerId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  LocalMachineRpcRequestSchema,
  type LocalMachineRpcRequest,
} from '@lody/shared/local-machine-rpc';
import { isE2eeFeatureMethod } from '@lody/shared/e2ee-rpc';
import {
  encryptedRemoteEditAndResendAvailable,
  encryptedRemoteSteerAvailable,
} from '../src/lib/encrypted-machine-controls';
import {
  createWorkspaceMachineRpcFacade,
  type WorkspaceMachineRpcFacadeDeps,
} from '../src/providers/workspace-machine-rpc-facade';
import { CodeCollabSessionFileProvider } from '../src/lib/code-collab-session-file-provider';
import { mintPreviewControlProof } from '../src/lib/preview-control-api';
import { installCloudHttpPort } from '../src/lib/cloud-http-port';

vi.mock('../src/lib/preview-control-api', () => ({ mintPreviewControlProof: vi.fn() }));

const workspaceId = 'workspace-1' as WorkspaceId;
const localMachineId = 'machine-local' as MachineId;
const remoteMachineId = 'machine-remote' as MachineId;
const sessionId = 'session-1' as SessionId;
const cloudTargetRouter: WorkspaceMachineRpcFacadeDeps['targetRouter'] = {
  getPlaneForMachine: () => 'cloud',
  resolvePlaneForMachine: async () => 'cloud',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('createWorkspaceMachineRpcFacade', () => {
  it('marks missing non-E2EE remote plugin transport as local_only', async () => {
    const plaintextFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: false,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw Error('plaintext cloud plugin RPC must not be called');
      },
    });
    await expect(
      plaintextFacade.requestPlugin(remoteMachineId, { method: 'plugin/catalog', params: {} })
    ).rejects.toMatchObject({ message: 'Plugin transport unavailable', code: 'local_only' });

    const encryptedFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw Error('plaintext cloud plugin RPC must not be called');
      },
    });
    await expect(
      encryptedFacade.requestPlugin(remoteMachineId, { method: 'plugin/catalog', params: {} })
    ).rejects.toMatchObject({
      message: 'Plugin transport unavailable',
      code: 'transport_unavailable',
    });
  });

  it('routes plugin control through encrypted transport and rejects oversized UTF-8 invocations', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw Error('plaintext unavailable');
      },
      requestEncryptedFeature: async (request) => {
        if (request.method === 'plugin/control')
          return { ok: false, error: 'owner authorization denied' };
        if (request.method !== 'plugin/catalog') throw Error('Unexpected encrypted request');
        return { ok: true, result: { type: 'plugin/catalog', installations: [] } };
      },
    });
    expect(
      await facade.requestPlugin(remoteMachineId, { method: 'plugin/catalog', params: {} })
    ).toMatchObject({ transport: 'encrypted', installations: [] });
    await expect(
      facade.requestPlugin(remoteMachineId, {
        method: 'plugin/control',
        params: { pluginId: 'test', action: 'reload' },
      })
    ).rejects.toThrow('owner authorization denied');
    await expect(
      facade.requestPlugin(remoteMachineId, {
        method: 'plugin/query',
        params: {
          pluginId: 'test',
          descriptorId: 'lookup',
          scope: 'machine',
          target: { workspaceId, machineId: remoteMachineId },
          input: '界'.repeat(88_000),
        },
      })
    ).rejects.toThrow('256 KiB');
  });
  it('exposes project creation approval only on an owner catalog and sends no implicit read permission', async () => {
    const { readPluginCatalog } = await import('../src/plugins/workspace-catalog');
    const issued: LocalMachineRpcRequest[] = [];
    const workflowInstallation = {
      issuer: 'owner',
      installationId: '12345678-1234-4123-8123-123456789abc',
      machineDigest: '1'.repeat(64),
      targetDevice: '2'.repeat(64),
    };
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw Error('No plaintext route');
      },
      requestEncryptedFeature: async (request) => {
        if (request.method === 'plugin/catalog')
          return {
            ok: true,
            result: {
              type: request.method,
              installations: [
                {
                  manifest: {
                    id: 'test-workflow',
                    title: 'Verifier',
                    permissions: ['workflow.autonomous', 'sessions.write'],
                    version: '1.0.0',
                    sdk: '^1.0.0',
                    machine: 'machine.js',
                  },
                  enabled: true,
                  source: { kind: 'builtin' },
                  workflowInstallation,
                },
              ],
            },
          };
        if (
          request.method !== 'plugin/control' ||
          request.params.action !== 'manage-workflow-grant'
        )
          throw Error('Unexpected request');
        issued.push(LocalMachineRpcRequestSchema.parse(request));
        return {
          ok: true,
          result: {
            type: 'plugin/control',
            action: 'manage-workflow-grant',
            active: request.params.grant.action === 'grant',
          },
        };
      },
    });
    const catalog = (owner: boolean) =>
      readPluginCatalog(
        workspaceId,
        { machineId: remoteMachineId, owner },
        facade.requestPlugin,
        () => () => {
          throw Error('No plugin execution');
        }
      );
    expect((await catalog(false))[0]?.workflowApproval).toBeUndefined();
    const approval = (await catalog(true))[0]!.workflowApproval!;
    expect(issued).toEqual([]);
    await approval('project-1', 'grant', ['reviewer'], ['sessions.create']);
    expect(issued[0]?.params).toMatchObject({
      action: 'manage-workflow-grant',
      grant: {
        grant_id: expect.any(String),
        allowed_ops: ['sessions.create'],
        allowed_role_ids: ['reviewer'],
        allowed_project_ids: ['project-1'],
        issued_by_user_id: 'owner',
      },
    });
    await expect(
      approval('project-1', 'revoke', ['reviewer'], ['sessions.create'])
    ).rejects.toThrow('No active grant');
  });
  it('negotiates blob persistence and read-classified encrypted diff calls', async () => {
    for (const [plane, protectedContent, supported, persist] of [
      ['local', false, true, false],
      ['cloud', false, true, true],
      ['cloud', true, true, false],
      ['cloud', false, false, true],
    ] as const) {
      let role: 'read' | 'write' = 'read';
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent,
        protectedCodeCollabRole: () => role,
        getMachineProtocolCapabilities: async () =>
          supported ? { codeCollabDiffBlobs: 1 } : undefined,
        targetRouter: {
          getPlaneForMachine: () => plane,
          resolvePlaneForMachine: async () => plane,
        },
        getMachineRpcClient: async () => {
          throw new Error('Plaintext fallback opened.');
        },
        requestEncryptedFeature: async (request) => {
          expect(request.ownerSessionId).toBe('parent');
          expect(request.params).toHaveProperty('sessionId', sessionId);
          if (request.method === 'code-collab/open-diff-manifest')
            return { ok: true, result: { status: 'ok', entries: [], nextCursor: null } };
          if (request.method === 'code-collab/read-blob')
            return {
              ok: true,
              result: { offset: 0, length: 0, totalBytes: 0, encoding: 'gzip-base64', data: '' },
            };
          throw new Error('Unexpected action.');
        },
      });
      expect(await facade.getDiffBlobTransportOptions(remoteMachineId)).toEqual({
        supported,
        persist,
        scope: workspaceId,
      });
      if (protectedContent) {
        for (const access of ['read', 'write'] as const) {
          role = access;
          expect(
            await facade.requestCodeCollabOpenDiffManifest(
              remoteMachineId,
              { sessionId, path: 'a.ts' },
              { ownerSessionId: 'parent' }
            )
          ).toEqual({ status: 'ok', entries: [], nextCursor: null });
          expect(
            await facade.requestCodeCollabReadBlob(
              remoteMachineId,
              { sessionId, key: `sha256:${'1'.repeat(64)}`, offset: 0, length: 100 },
              { ownerSessionId: 'parent' }
            )
          ).toMatchObject({ offset: 0, length: 0, totalBytes: 0 });
        }
      }
    }
  });

  it.each([true, false])(
    'does not wait for cold routing to classify the optional blob cache (supported=%s)',
    async (supported) => {
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async () =>
          supported ? { codeCollabDiffBlobs: 1 } : undefined,
        targetRouter: {
          getPlaneForMachine: () => null,
          resolvePlaneForMachine: async () => {
            throw new Error('workspace_target_pending');
          },
        },
        getMachineRpcClient: async () => {
          throw new Error('No body RPC expected.');
        },
      });
      expect(await facade.getDiffBlobTransportOptions(remoteMachineId)).toEqual({
        supported,
        scope: workspaceId,
        persist: false,
      });
    }
  );

  it('binds a remote answer to the exact bytes delivered to its owner without disclosing the answer to the proof issuer', async () => {
    const operations: unknown[] = [];
    const uninstall = installCloudHttpPort({
      authBaseUrl: 'https://auth.test',
      serverBaseUrl: null,
      mintAutomationControlProof: async (intent) => {
        operations.push(intent.operation);
        return {
          runtimeNonce: intent.runtimeNonce,
          requestId: intent.requestId,
          requestToken: 'proof',
        };
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'token',
      getMachineProtocolCapabilities: async () => ({
        pendingInteractions: 1,
        remoteAutomationControl: 1,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestAutomationControlHandshake: async () => ({
            success: true,
            runtimeNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          }),
          requestSessionAutomationControl: async ({
            operation,
          }: {
            operation: { commandJson: string };
          }) => {
            expect(operations).toEqual([
              {
                type: 'interactions',
                digest: createHash('sha256').update(operation.commandJson).digest('hex'),
              },
            ]);
            const { reply } = JSON.parse(operation.commandJson);
            expect(reply.outcome._meta.answer).toBe('private response');
            return {
              sessionId,
              success: true,
              result: {
                type: 'interactions',
                result: {
                  type: 'session/respond-interaction_response',
                  sessionId,
                  responseId: reply.responseId,
                  disposition: 'accepted',
                },
              },
            };
          },
        }) as never,
    });
    try {
      expect(
        await facade.requestSessionInteractions(remoteMachineId, sessionId, 'user', {
          action: 'respond',
          reply: {
            interactionId: crypto.randomUUID(),
            turnId: 'turn',
            requestId: 'request',
            responseId: crypto.randomUUID(),
            outcome: {
              outcome: 'selected',
              optionId: 'confirm',
              _meta: { answer: 'private response' },
            },
          },
        })
      ).toMatchObject({ disposition: 'accepted' });
    } finally {
      uninstall();
    }
  });

  it('rejects a mismatched encrypted interaction snapshot without reading a plaintext channel', async () => {
    const plaintext = vi.fn();
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: plaintext,
      requestEncryptedFeature: async (request) => {
        expect(request).toMatchObject({
          method: 'session/list-interactions',
          params: { sessionId },
        });
        return {
          ok: true,
          result: { type: 'session/list-interactions_response', sessionId: 'other', pending: [] },
        };
      },
    });
    await expect(
      facade.requestSessionInteractions(remoteMachineId, sessionId, 'user', { action: 'list' })
    ).rejects.toThrow('target mismatch');
    expect(plaintext).not.toHaveBeenCalled();
  });

  it('retrieves every remote wait page using a separately authorized cursor', async () => {
    const claims: unknown[] = [];
    const uninstall = installCloudHttpPort({
      authBaseUrl: 'https://auth.test',
      serverBaseUrl: null,
      mintAutomationControlProof: async (intent) => {
        claims.push(intent.operation);
        return {
          runtimeNonce: intent.runtimeNonce,
          requestId: intent.requestId,
          requestToken: 'proof',
        };
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'user-token',
      getMachineProtocolCapabilities: async () => ({ remoteAutomationControl: 1, rpcSecretV2: 1 }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestAutomationControlHandshake: async () => ({
            success: true,
            runtimeNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          }),
          requestSessionAutomationControl: async ({
            operation,
          }: {
            operation: { after?: string };
          }) => ({
            type: 'session/automation-control_response',
            sessionId,
            success: true,
            result: operation.after
              ? { type: 'list', waits: [{ id: 'second' }] }
              : { type: 'list', waits: [{ id: 'first' }], next: 'first' },
          }),
        }) as never,
    });
    try {
      expect(
        await facade.requestSessionAutomationControl(remoteMachineId, sessionId, 'user', {
          type: 'list',
        })
      ).toEqual({ type: 'list', waits: [{ id: 'first' }, { id: 'second' }] });
      expect(claims).toEqual([{ type: 'list' }, { type: 'list', after: 'first' }]);
    } finally {
      uninstall();
    }
  });
  it('sends the exact authenticated remote automation operation to the owning machine', async () => {
    const nonce = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const claims: unknown[] = [];
    const uninstall = installCloudHttpPort({
      authBaseUrl: 'https://auth.test',
      serverBaseUrl: null,
      mintAutomationControlProof: async (intent, token) => {
        expect(token).toBe('signed-in-user');
        claims.push(intent);
        return {
          runtimeNonce: intent.runtimeNonce,
          requestId: intent.requestId,
          requestToken: 'synthetic-proof',
        };
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'signed-in-user',
      getMachineProtocolCapabilities: async () => ({ remoteAutomationControl: 1, rpcSecretV2: 1 }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestAutomationControlHandshake: async () => ({ success: true, runtimeNonce: nonce }),
          requestSessionAutomationControl: async (request: {
            sessionId: string;
            ownerSessionId: string;
            requesterUserId: string;
            operation: unknown;
            proof: { requestId: string };
            responseRecipient: { publicKey: unknown };
          }) => {
            expect(request).toMatchObject({
              sessionId,
              ownerSessionId: sessionId,
              requesterUserId: 'user',
              operation: { type: 'configure', settings: { recoverCapacity: true } },
            });
            expect(claims[0]).toMatchObject({
              workspaceId,
              machineId: remoteMachineId,
              sessionId,
              requesterUserId: 'user',
              operation: request.operation,
              runtimeNonce: nonce,
              requestId: request.proof.requestId,
              responseKey: request.responseRecipient.publicKey,
            });
            return {
              type: 'session/automation-control_response',
              sessionId,
              success: true,
              result: { type: 'settings', settings: { recoverCapacity: true } },
            };
          },
        }) as never,
    });
    try {
      expect(
        await facade.requestSessionAutomationControl(remoteMachineId, sessionId, 'user', {
          type: 'configure',
          settings: { recoverCapacity: true },
        })
      ).toEqual({ type: 'settings', settings: { recoverCapacity: true } });
    } finally {
      uninstall();
    }
  });

  it('requires fileDownload capability before requesting paid download bytes', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => ({}),
      getMachineRpcClient: async () => {
        throw new Error('Old daemon must not receive a download request');
      },
    });
    expect(
      await facade.requestFileDownloadChunk(remoteMachineId, {
        sessionId,
        path: 'a.bin',
        offset: 0,
      })
    ).toEqual({ status: 'error', code: 'unsupported_protocol' });
  });

  it('requires localAttachmentDownload support before sending a local reference to an older daemon', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => ({ fileDownload: 1 }),
      getMachineRpcClient: async () => {
        throw new Error('Local references must not become path downloads on an old daemon');
      },
    });
    expect(
      await facade.requestFileDownloadChunk(remoteMachineId, {
        sessionId,
        path: 'input.txt',
        offset: 0,
        attachment: {
          type: 'local_attachment',
          path: '/synthetic/input.txt',
          machineId: remoteMachineId,
          kind: 'file',
          fileName: 'input.txt',
          mimeType: 'text/plain',
          sizeBytes: 1,
        },
      })
    ).toEqual({ status: 'error', code: 'unsupported_protocol' });
  });

  it('sends file search, skill fingerprints and display names only to daemons that can parse them', async () => {
    vi.stubGlobal('window', {});
    const sent: unknown[] = [];
    let skillsVersion = 0;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> =>
        skillsVersion ? { localProjectSkillsFingerprint: skillsVersion } : {},
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestLocalProjectControl: async ({ request }: { request: { type: string } }) => {
            sent.push(request);
            return { ok: true, type: request.type, result: { groups: [] } };
          },
        }) as never,
    });

    const search = await facade.requestLocalProjectControl({
      type: 'local-project/search-files',
      machineId: remoteMachineId,
      workspaceId,
      localProjectId: 'lp-1' as never,
      query: 'btn',
    });
    expect(search).toMatchObject({ ok: false, data: { reason: 'unsupported_protocol' } });

    const request = {
      type: 'local-project/list-global-skills' as const,
      machineId: remoteMachineId,
      workspaceId,
    };
    for (const version of [0, 1, 2]) {
      skillsVersion = version;
      await facade.requestLocalProjectControl({
        ...request,
        magpieGatewayUrl: 'http://127.0.0.1:3425',
        knownFingerprint: 'fp',
        includeDisplayNames: true,
      });
    }
    expect(sent).toEqual([
      request,
      { ...request, knownFingerprint: 'fp' },
      { ...request, knownFingerprint: 'fp', includeDisplayNames: true },
    ]);
  });

  it('does not fall back to cloud for a local file download without IPC', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => ({ fileDownload: 1 }),
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw new Error('Local files must not use cloud');
      },
    });
    expect(
      await facade.requestFileDownloadChunk(localMachineId, { sessionId, path: 'a.bin', offset: 0 })
    ).toEqual({ status: 'error', code: 'unsupported_protocol' });
  });

  it('negotiates relative-link discovery without downgrading to an ordinary preview', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => ({}),
      getMachineRpcClient: async () => {
        throw new Error('Must not read an ambiguous path on an old daemon');
      },
    });
    expect(
      await facade.requestFilePreview(remoteMachineId, {
        sessionId,
        path: 'docs/a.md',
        resolveMarkdownLink: true,
      })
    ).toMatchObject({ status: 'error', code: 'unsupported_protocol' });
  });

  it('resolves same-machine links without consulting daemon capabilities', async () => {
    const result = { status: 'resolved-link', v: 3, candidates: [{ path: 'a.md' }] };
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (_channel: string, request: { resolveMarkdownLink?: boolean }) =>
          request.resolveMarkdownLink ? result : null,
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => {
        throw new Error('Daemon offline');
      },
      getMachineRpcClient: async () => {
        throw new Error('No cloud fallback');
      },
    });
    expect(
      await facade.requestFilePreview(
        localMachineId,
        { sessionId, path: 'a.md', resolveMarkdownLink: true },
        { workspaceRoot: '/repo' }
      )
    ).toEqual(result);
  });

  it.each<MachineProtocolCapabilities | undefined>([undefined, {}, { previewControl: 0 }])(
    'rejects unsupported remote preview control before handshake or authorization (%j)',
    async (protocolCapabilities) => {
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async () => protocolCapabilities,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () =>
          ({
            requestPreviewControl: () => {
              throw new Error('Unexpected handshake');
            },
            requestSessionPreviewStatus: () => {
              throw new Error('Unexpected preview RPC');
            },
          }) as never,
      });
      await expect(
        facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner')
      ).resolves.toMatchObject({
        success: false,
        message: 'Update this machine to manage remote previews.',
      });
      expect(mintPreviewControlProof).not.toHaveBeenCalled();
    }
  );

  it('sends Web preview create, status, and ordinary revoke directly on v2 daemons without handshake or proof minting', async () => {
    const requestPreviewControl = vi.fn();
    const requestSessionPreviewStatus = vi.fn(async (request: { proof?: unknown }) => {
      expect(request.proof).toBeUndefined();
      return {
        type: 'session/preview-status_response',
        sessionId,
        success: true,
        connection: { status: 'closed', closedReason: 'idle_timeout' },
      };
    });
    const requestSessionPreviewCreate = vi.fn(async (request: { proof?: unknown }) => {
      expect(request.proof).toBeUndefined();
      return {
        type: 'session/preview-create_response',
        sessionId,
        success: true,
        connection: { status: 'active', publicUrl: 'https://fast.trycloudflare.com/' },
      };
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'test-login-token',
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestPreviewControl,
          requestSessionPreviewStatus,
          requestSessionPreviewCreate,
        }) as never,
    });
    await expect(
      facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner', {
        renewEndpointId: 'endpoint-1',
      })
    ).resolves.toMatchObject({
      success: true,
      connection: { status: 'closed', closedReason: 'idle_timeout' },
    });
    const target = { protocol: 'http' as const, host: '127.0.0.1', port: 5173 };
    await expect(
      facade.requestSessionPreviewCreate(remoteMachineId, sessionId, 'owner', target, {
        source: 'browser_address',
        targetClass: 'loopback',
        target,
        confirmedByUserId: 'owner',
        confirmedAt: Date.now(),
      })
    ).resolves.toMatchObject({
      success: true,
      connection: { status: 'active' },
    });
    expect(requestPreviewControl).not.toHaveBeenCalled();
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
  });

  it('uses the dedicated handshake nonce for legacy v1 remote preview proof and caches/retries on runtime nonce change', async () => {
    const firstNonce = '00000000-0000-4000-8000-000000000001';
    const secondNonce = '00000000-0000-4000-8000-000000000002';
    let currentNonce = firstNonce;
    const requestPreviewControl = vi.fn(async () => ({
      success: true,
      runtimeNonce: currentNonce,
    }));
    vi.mocked(mintPreviewControlProof).mockImplementation(async (intent, token) => {
      expect(token).toBe('test-login-token');
      return {
        runtimeNonce: intent.runtimeNonce,
        requestId: intent.requestId,
        requestToken: `proof-${intent.runtimeNonce}`,
      };
    });
    let statusCalls = 0;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'test-login-token',
      getMachineProtocolCapabilities: async () => ({
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        previewControl: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineStatus: () => {
            throw new Error('Unexpected machine status');
          },
          requestPreviewControl,
          requestSessionPreviewStatus: async (request: {
            proof?: { runtimeNonce: string; requestToken: string };
          }) => {
            statusCalls += 1;
            if (statusCalls === 3 && request.proof?.runtimeNonce === firstNonce) {
              return {
                type: 'session/preview-status_response',
                sessionId,
                success: false,
                message: 'Preview runtime changed; retry.',
              };
            }
            expect(request.proof).toMatchObject({
              runtimeNonce: currentNonce,
              requestToken: `proof-${currentNonce}`,
            });
            return {
              type: 'session/preview-status_response',
              sessionId,
              success: true,
              connection: { status: 'closed', closedReason: 'idle_timeout' },
            };
          },
        }) as never,
    });
    await expect(
      facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner', {
        renewEndpointId: 'endpoint-1',
      })
    ).resolves.toMatchObject({
      success: true,
      connection: { status: 'closed', closedReason: 'idle_timeout' },
    });
    await expect(
      facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner')
    ).resolves.toMatchObject({ success: true });
    expect(requestPreviewControl).toHaveBeenCalledTimes(1);

    currentNonce = secondNonce;
    await expect(
      facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner')
    ).resolves.toMatchObject({ success: true });
    expect(requestPreviewControl).toHaveBeenCalledTimes(2);
  });

  it.each([null, { success: false, error: 'handshake unavailable' }])(
    'does not mint authorization after a failed handshake (%j)',
    async (handshake) => {
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async () => ({
          ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
          previewControl: 1,
        }),
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () =>
          ({
            requestPreviewControl: async () => handshake,
            requestSessionPreviewStatus: () => {
              throw new Error('Unexpected preview RPC');
            },
          }) as never,
      });
      await expect(
        facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner')
      ).resolves.toMatchObject({
        success: false,
        message:
          handshake?.error ??
          'The machine did not respond to preview control authorization in time.',
      });
      expect(mintPreviewControlProof).not.toHaveBeenCalled();
    }
  );

  it('controls a local preview without a login token or cloud proof', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('Unexpected cloud HTTP');
    });
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (_channel: string, request: { method: string; params: object }) => {
          expect(request.method).toBe('session/preview-status');
          expect(request.params).toEqual({
            sessionId,
            requestedByUserId: 'local-owner',
            renewEndpointId: undefined,
          });
          return {
            ok: true,
            result: {
              type: 'session/preview-status_response',
              sessionId,
              success: true,
              connection: { status: 'closed', closedReason: 'idle_timeout' },
            },
          };
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud RPC');
      },
    });
    await expect(
      facade.requestSessionPreviewStatus(localMachineId, sessionId, 'local-owner')
    ).resolves.toMatchObject({
      success: true,
      connection: { status: 'closed', closedReason: 'idle_timeout' },
    });
  });

  it('sends iOS Simulator control to this machine without a login token, proof or cloud', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('Unexpected cloud HTTP');
    });
    const requests: unknown[] = [];
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (_channel: string, request: { method: string; params: object }) => {
          requests.push(request);
          return {
            ok: true,
            result: {
              type: 'ios-simulator/control_response',
              sessionId,
              success: true,
              devices: [],
            },
          };
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => undefined,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud RPC');
      },
    });
    await expect(
      facade.requestIosSimulatorControl({
        machineId: localMachineId,
        sessionId,
        requestedByUserId: 'local-owner',
        command: { action: 'list' },
      })
    ).resolves.toMatchObject({ success: true, devices: [] });
    expect(requests).toMatchObject([
      {
        method: 'ios-simulator/control',
        params: { sessionId, requestedByUserId: 'local-owner', command: { action: 'list' } },
      },
    ]);
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
  });

  it('sends Android Emulator control to this machine without a login token, proof or cloud', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('Unexpected cloud HTTP');
    });
    const requests: unknown[] = [];
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (_channel: string, request: { method: string; params: object }) => {
          requests.push(request);
          return {
            ok: true,
            result: {
              type: 'android-emulator/control_response',
              sessionId,
              success: true,
              devices: [],
            },
          };
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => undefined,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud RPC');
      },
    });
    await expect(
      facade.requestAndroidEmulatorControl({
        machineId: localMachineId,
        sessionId,
        requestedByUserId: 'local-owner',
        command: { action: 'list' },
      })
    ).resolves.toMatchObject({ success: true, devices: [] });
    expect(requests).toMatchObject([
      {
        method: 'android-emulator/control',
        params: { sessionId, requestedByUserId: 'local-owner', command: { action: 'list' } },
      },
    ]);
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
  });

  it('signs the exact remote iOS Simulator command with the preview handshake nonce', async () => {
    const runtimeNonce = '00000000-0000-4000-8000-000000000002';
    const command = { action: 'stop', operationId: 'op-7' } as const;
    vi.mocked(mintPreviewControlProof).mockImplementation(async (intent) => {
      expect(intent).toMatchObject({
        machineId: remoteMachineId,
        sessionId,
        requesterUserId: 'owner',
        runtimeNonce,
        operation: { action: 'ios-simulator', command },
      });
      return { runtimeNonce, requestId: intent.requestId, requestToken: 'sim-proof' };
    });
    const sent: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'test-login-token',
      getMachineProtocolCapabilities: async () => ({
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        previewControl: 1,
        iosSimulator: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestPreviewControl: async () => ({ success: true, runtimeNonce }),
          requestIosSimulatorControl: async (request: unknown) => {
            sent.push(request);
            return { type: 'ios-simulator/control_response', sessionId, success: true };
          },
        }) as never,
    });
    await expect(
      facade.requestIosSimulatorControl({
        machineId: remoteMachineId,
        sessionId,
        requestedByUserId: 'owner',
        command,
      })
    ).resolves.toMatchObject({ success: true });
    expect(sent).toMatchObject([
      {
        sessionId,
        requestedByUserId: 'owner',
        command,
        proof: { runtimeNonce, requestToken: 'sim-proof' },
      },
    ]);
  });

  it('keeps Pi discovery success and failure on the local machine route', async () => {
    const discovery = { version: 1, agentDir: '/fixture/pi', extensions: [], warnings: [] };
    let failed = false;
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async () =>
          failed
            ? { ok: false, error: 'Local failure' }
            : { ok: true, result: { success: true, discovery } },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineProtocolCapabilities: async () => ({ piExtensions: 1 }),
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud route');
      },
    });
    expect(await facade.requestMachinePiExtensions(localMachineId)).toEqual({
      success: true,
      discovery,
    });
    failed = true;
    expect(await facade.requestMachinePiExtensions(localMachineId)).toEqual({
      success: false,
      error: 'Local failure',
    });
  });
  it('never sends a scoped cancel to a daemon without the scoped-cancel protocol', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => undefined,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected RPC');
      },
    });
    expect(
      await facade.requestSessionCancel(remoteMachineId, sessionId, 'turn-1', {
        subagentTaskId: 'child-1',
      })
    ).toMatchObject({
      success: false,
      error: 'This machine does not support individual subagent cancellation.',
    });
  });

  it('reads local content with no daemon capability or live route, forwarding the original root', async () => {
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (channel: string, request: unknown) => {
          expect(channel).toBe('machineRpc.previewFile');
          expect(request).toEqual({
            machineId: localMachineId,
            path: 'notes.md',
            workspaceRoot: '/project',
          });
          return { status: 'ok', content: { text: 'offline document' } };
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => {
          throw new Error('Daemon identity unavailable');
        },
        resolvePlaneForMachine: async () => {
          throw new Error('Daemon offline');
        },
      },
      getMachineProtocolCapabilities: async () => {
        throw new Error('No daemon metadata');
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud IO');
      },
    });
    expect(
      await facade.requestFilePreview(
        localMachineId,
        { sessionId, path: 'notes.md' },
        { workspaceRoot: '/project' }
      )
    ).toMatchObject({ status: 'ok', content: { text: 'offline document' } });
  });

  it('keeps remote file reads on the remote owner after main rejects the local target', async () => {
    vi.stubGlobal('window', { __LODY_ELECTRON__: true, ipc: { invoke: async () => null } });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => undefined,
      getMachineRpcClient: async (machineId) => {
        expect(machineId).toBe(remoteMachineId);
        return {
          requestFilePreview: async (request: unknown) => {
            expect(request).toMatchObject({ path: '/remote/notes.md', sessionId });
            return { status: 'ok', content: { text: 'remote document' } };
          },
        } as never;
      },
    });
    expect(
      await facade.requestFilePreview(remoteMachineId, { sessionId, path: '/remote/notes.md' })
    ).toMatchObject({ status: 'ok', content: { text: 'remote document' } });
  });

  it('sends a member-root preview to the machine with its rootId, never to the local fast path', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('the Electron fast path resolves against the main root');
    });
    vi.stubGlobal('window', { __LODY_ELECTRON__: true, ipc: { invoke } });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => undefined,
      getMachineRpcClient: async () =>
        ({
          requestFilePreview: async (request: unknown) => {
            expect(request).toMatchObject({ sessionId, path: 'guide.md', rootId: 'member:docs' });
            return { status: 'ok', content: { text: 'member document' } };
          },
        }) as never,
    });
    expect(
      await facade.requestFilePreview(remoteMachineId, {
        sessionId,
        path: 'guide.md',
        rootId: 'member:docs',
      })
    ).toMatchObject({ status: 'ok', content: { text: 'member document' } });
  });

  it('does not route a local filesystem failure to the cloud', async () => {
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async () => {
          throw new Error('EACCES');
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => undefined,
      getMachineRpcClient: async () => {
        throw new Error('Unexpected cloud IO');
      },
    });
    expect(
      await facade.requestFilePreview(localMachineId, { sessionId, path: '/local/notes.md' })
    ).toMatchObject({ status: 'error', message: 'EACCES' });
  });

  it('does not fall back to a cloud preview while Electron local routing is unresolved', async () => {
    const invoke = vi.fn(async () => null);
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: { invoke },
    });
    const getMachineRpcClient = vi.fn();
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => null,
        resolvePlaneForMachine: vi.fn(async () => {
          throw new Error('workspace_target_identity_timeout');
        }),
      },
      getMachineRpcClient,
    });

    await expect(
      facade.requestFilePreview(localMachineId, { sessionId, path: '/tmp/local.txt' })
    ).resolves.toMatchObject({ status: 'error', code: 'transient_io' });
    expect(getMachineRpcClient).not.toHaveBeenCalled();
  });

  it('previews a member root on this machine through the local daemon with its rootId', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('machineRpc.send');
      return {
        ok: true as const,
        result: {
          status: 'ok',
          v: 3,
          path: 'guide.md',
          digest: { size: 6, sha256: 'a'.repeat(64) },
          content: { kind: 'text', text: 'member', encoding: 'utf8' },
        },
      };
    });
    vi.stubGlobal('window', { __LODY_ELECTRON__: true, ipc: { invoke } });
    const getMachineRpcClient = vi.fn();
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: vi.fn(async () => 'local' as const),
      },
      getMachineRpcClient,
    });

    await facade.requestFilePreview(
      localMachineId,
      { sessionId, path: 'guide.md', rootId: 'member:docs' },
      { ownerSessionId: sessionId }
    );
    expect(invoke).toHaveBeenCalledWith(
      'machineRpc.send',
      expect.objectContaining({
        method: 'file/preview',
        params: expect.objectContaining({ path: 'guide.md', rootId: 'member:docs' }),
      })
    );
    // Neither the main-root fast path nor a remote channel is involved.
    expect(invoke).not.toHaveBeenCalledWith('machineRpc.previewFile', expect.anything());
    expect(getMachineRpcClient).not.toHaveBeenCalled();
  });

  it('uses the local bridge without creating a cloud client for the local machine', async () => {
    const invoke = vi.fn(async () => ({
      ok: true as const,
      result: {
        type: 'session/cancel_response' as const,
        sessionId,
        success: true,
      },
    }));
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: { invoke },
    });
    const getMachineRpcClient = vi.fn();
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: vi.fn(async () => 'local' as const),
      },
      getMachineRpcClient,
    });

    await expect(
      facade.requestSessionCancel(localMachineId, sessionId, 'turn-1', { pauseInbox: false })
    ).resolves.toEqual({
      type: 'session/cancel_response',
      sessionId,
      success: true,
    });
    expect(invoke).toHaveBeenCalledWith(
      'machineRpc.send',
      expect.objectContaining({
        machineId: localMachineId,
        workspaceId,
        method: 'session/cancel',
        // Interrupt-and-send must reach the daemon as a non-pausing cancel.
        params: expect.objectContaining({ turnId: 'turn-1', pauseInbox: false }),
      })
    );
    expect(getMachineRpcClient).not.toHaveBeenCalled();
  });

  it('uses only the explicit same-machine cancel bridge in a protected cloud-only topology', async () => {
    let bridgeAvailable = true;
    let delivered: unknown;
    const invoke = async (_channel: string, request: unknown) => {
      delivered = request;
      return bridgeAvailable
        ? { ok: true, result: { type: 'session/cancel_response', sessionId, success: true } }
        : undefined;
    };
    vi.stubGlobal('window', { __LODY_ELECTRON__: true, ipc: { invoke } });
    let networkUsed = false;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      isLocalControlMachine: (machine) => machine === localMachineId,
      getMachineRpcClient: async () => {
        networkUsed = true;
        throw new Error('cloud RPC unavailable');
      },
    });
    expect(await facade.requestSessionCancel(localMachineId, sessionId, 'turn-1')).toMatchObject({
      success: true,
    });
    expect(delivered).toMatchObject({
      workspaceId,
      machineId: localMachineId,
      method: 'session/cancel',
    });
    bridgeAvailable = false;
    expect(await facade.requestSessionCancel(localMachineId, sessionId, 'turn-1')).toMatchObject({
      success: false,
      error: 'Local machine RPC is unavailable.',
    });
    expect(networkUsed).toBe(false);
  });
});

describe('rpc-secret peer requirements in the facade', () => {
  const nonce = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const keyType = (key: unknown) => (key as { type: string }).type;

  it.each([{ caps: { rpcSecretV2: 1 }, expected: 'rpc-secret-public-key-v2' }])(
    'signs automation and simulator intents with a $expected response key',
    async ({ caps, expected }) => {
      const intents: unknown[] = [];
      const sent: Array<{ responseRecipient: { publicKey: unknown } }> = [];
      const uninstall = installCloudHttpPort({
        authBaseUrl: 'https://auth.test',
        serverBaseUrl: null,
        mintAutomationControlProof: async (intent) => {
          intents.push(intent);
          return { runtimeNonce: nonce, requestId: intent.requestId, requestToken: 'proof' };
        },
      });
      vi.mocked(mintPreviewControlProof).mockImplementation(async (intent) => {
        intents.push(intent);
        return { runtimeNonce: nonce, requestId: intent.requestId, requestToken: 'proof' };
      });
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getSessionToken: () => 'signed-in-user',
        getMachineProtocolCapabilities: async () => ({
          ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
          remoteAutomationControl: 1,
          previewControl: 1,
          iosSimulator: 1,
          ...caps,
        }),
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () =>
          ({
            requestAutomationControlHandshake: async () => ({ success: true, runtimeNonce: nonce }),
            requestPreviewControl: async () => ({ success: true, runtimeNonce: nonce }),
            requestSessionAutomationControl: async (request: (typeof sent)[number]) => {
              sent.push(request);
              return {
                type: 'session/automation-control_response',
                sessionId,
                success: true,
                result: { type: 'settings', settings: { recoverCapacity: true } },
              };
            },
            requestIosSimulatorControl: async (request: (typeof sent)[number]) => {
              sent.push(request);
              return { type: 'ios-simulator/control_response', sessionId, success: true };
            },
          }) as never,
      });
      try {
        await facade.requestSessionAutomationControl(remoteMachineId, sessionId, 'user', {
          type: 'settings',
        });
        await expect(
          facade.requestIosSimulatorControl({
            machineId: remoteMachineId,
            sessionId,
            requestedByUserId: 'user',
            command: { action: 'list' },
          })
        ).resolves.toMatchObject({ success: true });
      } finally {
        uninstall();
      }
      // The key the hosted backend signs is the key the machine encrypts to.
      expect(
        intents.map((intent) =>
          keyType(
            (intent as { responseKey?: unknown }).responseKey ??
              (intent as { operation: { responseKey: unknown } }).operation.responseKey
          )
        )
      ).toEqual([expected, expected]);
      expect(sent.map((request) => keyType(request.responseRecipient.publicKey))).toEqual([
        expected,
        expected,
      ]);
    }
  );

  it.each([
    { caps: { rpcSecretV2: 1 }, outcome: 'v2' },
    { caps: {}, outcome: 'update-required' },
  ] as const)('negotiates Sorbet control keys (machine $caps)', async ({ caps, outcome }) => {
    const { createRpcSecretRecipient, encryptRpcSecret } = await import('@lody/loro-streams-rpc');
    const prepares: unknown[] = [];
    let executed = false;
    let machineRecipient: Awaited<ReturnType<typeof createRpcSecretRecipient>> | undefined;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        ...('rpcSecretV2' in caps ? { rpcSecretV2: caps.rpcSecretV2 } : {}),
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineSorbetControl: async (params: {
            action: string;
            requestId: string;
            operationEnvelope?: never;
            responseKey?: never;
          }) => {
            if (params.action === 'prepare') {
              prepares.push(params);
              machineRecipient = await createRpcSecretRecipient();
              return {
                type: 'machine/sorbet-control_response',
                machineId: remoteMachineId,
                success: true,
                action: 'prepare',
                requestId: params.requestId,
                runtimeNonce: nonce,
                operationPublicKey: machineRecipient.publicKey,
                expiresAt: Date.now() + 60_000,
              };
            }
            executed = true;
            const context = JSON.stringify([
              'machine/sorbet-control',
              workspaceId,
              remoteMachineId,
              params.requestId,
              nonce,
            ]);
            const operation = JSON.parse(
              await machineRecipient!.decrypt(params.operationEnvelope!, context)
            );
            expect(operation).toEqual({ method: 'sorbet/credentials-list', params: {} });
            return {
              type: 'machine/sorbet-control_response',
              machineId: remoteMachineId,
              success: true,
              action: 'execute',
              requestId: params.requestId,
              runtimeNonce: nonce,
              resultEnvelope: await encryptRpcSecret(
                params.responseKey!,
                JSON.stringify({
                  result: {
                    type: 'sorbet/credentials-list',
                    credentials: [],
                    authenticationMethods: [],
                  },
                }),
                context
              ),
            };
          },
        }) as never,
    });
    const pending = facade.requestLocalSorbetCredentials(remoteMachineId, {
      method: 'sorbet/credentials-list',
      params: {},
    });
    if (outcome === 'update-required') {
      await expect(pending).rejects.toThrow(/Update Lody on that machine/);
      expect(prepares).toEqual([]);
      expect(executed).toBe(false);
    } else {
      await expect(pending).resolves.toMatchObject({ type: 'sorbet/credentials-list' });
      expect(prepares).toEqual([expect.objectContaining({ rpcSecretVersion: 2 })]);
    }
  });

  it.each([
    {
      name: 'a machine whose request stream is gone',
      reply: {
        type: 'machine/git-host-control_response',
        machineId: remoteMachineId,
        success: false,
        error: 'machine_rpc_unavailable',
        message: 'Machine RPC request stream is missing; the CLI is not accepting RPC requests.',
      },
      error: /machine is not accepting requests.*cloud machine.*asleep/i,
    },
    {
      name: 'a machine that refuses the request',
      reply: {
        type: 'machine/git-host-control_response',
        machineId: remoteMachineId,
        success: false,
        error: 'internal_error',
        message: 'Git host remote control unavailable.',
      },
      error: /Git host remote control unavailable\./,
    },
    { name: 'a machine that never answers', reply: null, error: /did not respond in time/ },
  ] as const)('says why a Git host request failed: $name', async ({ reply, error }) => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        gitHostControl: 2,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({ requestMachineGitHostControl: async () => reply }) as never,
    });
    const result = await facade.requestMachineGitHostControl(remoteMachineId, {
      action: 'test',
      input: { kind: 'gitlab', baseUrl: 'https://gitlab.example.test', authMode: 'auto' },
    });
    expect(result).toMatchObject({ type: 'machine/git-host-control', ok: false });
    expect(result.ok ? '' : result.error).toMatch(error);
    expect(result.ok ? '' : result.error).not.toMatch(/could not be prepared/);
  });

  it('requires gitHostControl v3 before sending list-github-prs or list-gitlab-mrs', async () => {
    const sent: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        gitHostControl: 2,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineGitHostControl: async (params: unknown) => {
            sent.push(params);
            return null;
          },
        }) as never,
    });
    const ghRes = await facade.requestMachineGitHostControl(remoteMachineId, {
      action: 'list-github-prs',
      repoFullName: 'LodyAI/Lody',
    });
    const glRes = await facade.requestMachineGitHostControl(remoteMachineId, {
      action: 'list-gitlab-mrs',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://gitlab.com',
        repoPath: 'team/app',
      },
    });
    expect(sent).toEqual([]);
    expect(ghRes).toMatchObject({
      type: 'machine/git-host-control',
      ok: false,
      error: expect.stringMatching(/Pull Requests and Merge Requests/i),
    });
    expect(glRes).toMatchObject({
      type: 'machine/git-host-control',
      ok: false,
      error: expect.stringMatching(/Pull Requests and Merge Requests/i),
    });
  });

  it('fails closed on protectedContent workspaces when encrypted feature RPC is unavailable instead of falling back to plaintext sealed RPC', async () => {
    let clientRequested = false;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        gitHostControl: 3,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        clientRequested = true;
        return null as never;
      },
    });
    const res = await facade.requestMachineGitHostControl(remoteMachineId, {
      action: 'list-github-prs',
      repoFullName: 'LodyAI/Lody',
    });
    expect(clientRequested).toBe(false);
    expect(res).toMatchObject({ type: 'machine/git-host-control', ok: false });
  });

  it('routes remote machine/bot-triggers end-to-end through real sealed LoroStreamsMachineRpcClient/Server without leaking secrets', async () => {
    const {
      createBotTriggersOwnerProofSigner,
      LoroStreamsMachineRpcClient,
      LoroStreamsMachineRpcServer,
      verifyBotTriggersOwnerProof,
    } = await import('@lody/loro-streams-rpc');
    const remoteSessionId = 'bot-remote-session' as import('@lody/shared').SessionId;
    const secretValue = 'discord-bot-secret-token-xyz';
    const fixedNow = 1_750_000_000_000;
    const ownerUserId = 'user-facade-owner';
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

    const createChannel = () => {
      const queued: Array<{ messages: unknown[]; nextOffset: string; upToDate: boolean }> = [];
      const waiters: Array<
        (b: { messages: unknown[]; nextOffset: string; upToDate: boolean }) => void
      > = [];
      return {
        push(value: unknown) {
          const batch = { messages: [value], nextOffset: '1', upToDate: true };
          const waiter = waiters.shift();
          if (waiter) waiter(batch);
          else queued.push(batch);
        },
        readJsonLive: async (
          _id: string,
          _state: unknown,
          onBatch: (b: {
            messages: unknown[];
            nextOffset: string;
            upToDate: boolean;
          }) => Promise<void>,
          opts?: { signal?: AbortSignal }
        ) => {
          while (!opts?.signal?.aborted) {
            const batch =
              queued.shift() ??
              (await new Promise<{ messages: unknown[]; nextOffset: string; upToDate: boolean }>(
                (resolve, reject) => {
                  const onAbort = () => reject(new Error('aborted'));
                  opts?.signal?.addEventListener('abort', onAbort, { once: true });
                  waiters.push((next) => {
                    opts?.signal?.removeEventListener('abort', onAbort);
                    resolve(next);
                  });
                }
              ));
            await onBatch(batch);
          }
        },
      };
    };

    const runWithServer = async (
      controlBotTriggers?: (
        op: import('@lody/shared').MachineBotTriggersSealedOperation,
        meta: { requestId: string; runtimeNonce: string; signal: AbortSignal }
      ) => Promise<import('@lody/shared').SessionBotTriggersResponse>,
      signerSubjectUserId: string | null = ownerUserId
    ) => {
      const reqCh = createChannel();
      const resCh = createChannel();
      const wireLog: unknown[] = [];
      const abort = new AbortController();
      const makeStream = (
        inCh: ReturnType<typeof createChannel>,
        outCh: ReturnType<typeof createChannel>
      ) => ({
        ensureJsonStream: async () => {},
        appendJson: async (_id: string, value: unknown) => {
          wireLog.push(value);
          outCh.push(value);
          return '1';
        },
        readJsonLive: inCh.readJsonLive,
      });
      const server = new LoroStreamsMachineRpcServer({
        logger: { warn: () => {} },
        workspaceId,
        machineId: remoteMachineId,
        now: () => fixedNow,
        streamClient: makeStream(reqCh, resCh) as never,
        getMachineStatus: vi.fn(),
        refreshMachineAcpCapabilities: vi.fn(),
        ...(controlBotTriggers ? { controlBotTriggers } : {}),
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId: remoteMachineId,
        now: () => fixedNow,
        streamClient: makeStream(resCh, reqCh) as never,
      });
      const signBotTriggersOwnerProof =
        signerSubjectUserId === null
          ? undefined
          : createBotTriggersOwnerProofSigner({
              workspaceId,
              signal: abort.signal,
              getLoginToken: () => `login-${signerSubjectUserId}`,
              now: () => fixedNow,
              issueIdentity: async (input) => {
                const authGeneration = crypto.randomUUID();
                const expiresAt = fixedNow + 600_000;
                const payload = Buffer.from(
                  JSON.stringify({
                    workspaceId: input.workspaceId,
                    subjectUserId: signerSubjectUserId,
                    callerDeviceId: input.callerDeviceId,
                    authGeneration,
                    popPublicKey: input.popPublicKey,
                    expiresAt,
                  }),
                  'utf8'
                ).toString('base64url');
                const grantToken = `rpc-identity-v1.${payload}.${'A'.repeat(43)}`;
                issuedGrants.set(grantToken, {
                  subjectUserId: signerSubjectUserId,
                  callerDeviceId: input.callerDeviceId,
                  authGeneration,
                  popPublicKey: input.popPublicKey,
                  expiresAt,
                });
                return {
                  callerDeviceId: input.callerDeviceId,
                  authGeneration,
                  grantToken,
                  expiresAt,
                };
              },
            });
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        ...(signBotTriggersOwnerProof ? { signBotTriggersOwnerProof } : {}),
        getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
          botTriggersControl: 1,
          rpcSecretV2: 1,
        }),
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () => client,
      });
      await server.start();
      return {
        facade,
        wireLog,
        stop: () => {
          abort.abort();
          client.stop();
          server.stop();
        },
      };
    };

    const authorize = async (req: { grantToken: string }) => {
      const grant = issuedGrants.get(req.grantToken);
      if (!grant) return null;
      return { allowed: true, ...grant, replyKey: Buffer.alloc(32, 7).toString('base64url') };
    };

    const received: unknown[] = [];
    const live = await runWithServer(async (op, meta) => {
      const verified = await verifyBotTriggersOwnerProof({
        workspaceId,
        machineId: remoteMachineId,
        expectedOwnerUserId: ownerUserId,
        requestId: meta.requestId,
        runtimeNonce: meta.runtimeNonce,
        ownerSessionId: op.sessionId,
        operation: op,
        authorize,
        signal: meta.signal,
        now: () => fixedNow,
      });
      if (!verified.ok) {
        return {
          type: 'session/bot-triggers_response',
          sessionId: op.sessionId,
          ok: false,
          error: verified.error,
        };
      }
      received.push(op);
      return {
        type: 'session/bot-triggers_response' as const,
        sessionId: op.sessionId,
        ok: true,
        connectionId: 'conn_sealed_1',
      };
    });
    try {
      const res = await live.facade.requestMachineBotTriggers(remoteMachineId, {
        sessionId: remoteSessionId,
        action: {
          kind: 'connection_upsert',
          payload: {
            enabled: true,
            config: {
              pluginId: 'discord',
              settings: { applicationId: '1234567890' },
              channel: {
                enableDm: true,
                enableGroupAt: true,
                replyToMessage: false,
                accessPolicy: 'owner_only',
                groupSessionScope: 'per_chat',
                allowedGroupIds: [],
              },
            },
            secrets: { botToken: secretValue },
          },
        },
      });
      expect(res).toMatchObject({ ok: true, connectionId: 'conn_sealed_1' });
      expect(received).toHaveLength(1);
      const wireTranscript = JSON.stringify(live.wireLog);
      expect(wireTranscript).not.toContain(secretValue);
      expect(wireTranscript).not.toContain('conn_sealed_1');
      expect(wireTranscript).not.toContain('rpc-identity-v1.');
    } finally {
      live.stop();
    }

    // Missing ordinary Streams owner-proof signer fails closed without sending any RPC.
    const unsigned = await runWithServer(undefined, null);
    try {
      const refused = await unsigned.facade.requestMachineBotTriggers(remoteMachineId, {
        sessionId: remoteSessionId,
        action: { kind: 'status' },
      });
      expect(refused).toMatchObject({
        type: 'session/bot-triggers_response',
        ok: false,
        error: expect.stringMatching(/authorization is unavailable/i),
      });
      expect(unsigned.wireLog).toHaveLength(0);
    } finally {
      unsigned.stop();
    }

    // Encrypted-workspace daemon withholding ordinary controlBotTriggers surfaces a clear error.
    const withheld = await runWithServer(undefined, ownerUserId);
    try {
      const refused = await withheld.facade.requestMachineBotTriggers(remoteMachineId, {
        sessionId: remoteSessionId,
        action: { kind: 'status' },
      });
      expect(refused).toMatchObject({
        type: 'session/bot-triggers_response',
        ok: false,
        error: expect.stringMatching(/Bot trigger remote control unavailable/i),
      });
    } finally {
      withheld.stop();
    }
  });

  it('gates remote machine/bot-triggers on botTriggersControl capability and E2EE encrypted channel fail-closed', async () => {
    const remoteSessionId = 'bot-remote-session' as import('@lody/shared').SessionId;
    let clientCalled = false;

    const outdatedFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        clientCalled = true;
        return null as never;
      },
    });
    const outdatedRes = await outdatedFacade.requestMachineBotTriggers(remoteMachineId, {
      sessionId: remoteSessionId,
      action: { kind: 'status' },
    });
    expect(clientCalled).toBe(false);
    expect(outdatedRes).toMatchObject({
      type: 'session/bot-triggers_response',
      ok: false,
      error: expect.stringMatching(/Update Lody/i),
    });

    // Encrypted workspace uses requestEncryptedFeature and never falls back to ordinary Streams.
    const encryptedRequests: unknown[] = [];
    const e2eeFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        botTriggersControl: 1,
        e2eeRemoteControl: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      requestEncryptedFeature: async (req) => {
        encryptedRequests.push(req);
        return {
          ok: true,
          result: {
            type: 'session/bot-triggers_response',
            sessionId: remoteSessionId,
            ok: true,
            triggers: [],
          },
        };
      },
      getMachineRpcClient: async () => {
        clientCalled = true;
        return null as never;
      },
    });
    const e2eeRes = await e2eeFacade.requestMachineBotTriggers(remoteMachineId, {
      sessionId: remoteSessionId,
      action: { kind: 'status' },
    });
    expect(clientCalled).toBe(false);
    expect(e2eeRes).toMatchObject({ ok: true, triggers: [] });
    expect(encryptedRequests).toEqual([
      expect.objectContaining({
        machineId: remoteMachineId,
        workspaceId,
        method: 'machine/bot-triggers',
      }),
    ]);

    // Encrypted workspace without requestEncryptedFeature fails closed.
    const e2eeUnavailableFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        botTriggersControl: 1,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        clientCalled = true;
        return null as never;
      },
    });
    const e2eeUnavailableRes = await e2eeUnavailableFacade.requestMachineBotTriggers(
      remoteMachineId,
      {
        sessionId: remoteSessionId,
        action: { kind: 'status' },
      }
    );
    expect(clientCalled).toBe(false);
    expect(e2eeUnavailableRes).toMatchObject({ ok: false });
  });

  it('decrypts large remote Sorbet model catalogs (>30 KB)', async () => {
    const configId = 'sorbet-config' as import('@lody/shared').AgentConfigId;
    const { createRpcSecretRecipient, encryptRpcSecret } = await import('@lody/loro-streams-rpc');
    const { SorbetRemoteResultEnvelopeSchema } = await import('@lody/shared/local-machine-rpc');
    const largeModels = Array.from({ length: 240 }, (_, index) => ({
      selector: `gateway/enterprise-model-${index}`,
      providerId: 'gateway',
      modelId: `enterprise-model-${index}`,
      displayName: `Enterprise Reasoning Model ${index} (200K Context Window)`,
    }));
    let machineRecipient: Awaited<ReturnType<typeof createRpcSecretRecipient>> | undefined;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> => ({
        sorbetRemoteRpc: 1,
        sorbetProviders: 3,
        rpcSecretV2: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineSorbetControl: async (params: {
            action: string;
            requestId: string;
            operationEnvelope?: never;
            responseKey?: never;
          }) => {
            if (params.action === 'prepare') {
              machineRecipient = await createRpcSecretRecipient();
              return {
                type: 'machine/sorbet-control_response',
                machineId: remoteMachineId,
                success: true,
                action: 'prepare',
                requestId: params.requestId,
                runtimeNonce: nonce,
                operationPublicKey: machineRecipient.publicKey,
                expiresAt: Date.now() + 60_000,
              };
            }
            const context = JSON.stringify([
              'machine/sorbet-control',
              workspaceId,
              remoteMachineId,
              params.requestId,
              nonce,
            ]);
            const operation = JSON.parse(
              await machineRecipient!.decrypt(params.operationEnvelope!, context)
            );
            expect(operation).toEqual({
              method: 'sorbet/models-list',
              params: { configId },
            });
            return {
              type: 'machine/sorbet-control_response',
              machineId: remoteMachineId,
              success: true,
              action: 'execute',
              requestId: params.requestId,
              runtimeNonce: nonce,
              resultEnvelope: await encryptRpcSecret(
                params.responseKey!,
                JSON.stringify({
                  result: {
                    type: 'sorbet/models-list',
                    models: largeModels,
                  },
                }),
                context,
                SorbetRemoteResultEnvelopeSchema
              ),
            };
          },
        }) as never,
    });

    const response = await facade.requestLocalSorbetProviders(remoteMachineId, {
      method: 'sorbet/models-list',
      params: { configId },
    });
    expect(response).toEqual({
      type: 'sorbet/models-list',
      models: largeModels,
    });
  });
});

describe('machine bug report client log', () => {
  const clientLog = {
    encoding: 'gzip-base64' as const,
    data: 'H4sIAAAAAAAAA8vJLC4BAQAA//8DAOKaL3oEAAAA',
    rawBytes: 4,
    compressedBytes: 28,
  };

  /** A daemon whose strict request schema predates `clientLog` refuses it outright. */
  const facadeFor = (protocolCapabilities: Record<string, number> | undefined) => {
    const received: Array<Record<string, unknown>> = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => protocolCapabilities,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineBugReport: async (params: Record<string, unknown>) => {
            received.push(params);
            if ('clientLog' in params && !protocolCapabilities?.bugReportClientLog) {
              throw new Error('invalid_params: unrecognized key "clientLog"');
            }
            return {
              type: 'machine/bug-report_response',
              machineId: remoteMachineId,
              success: true,
              bugReportId: 'bug-1',
            };
          },
        }) as never,
    });
    return { facade, received };
  };
  const report = {
    description: 'diff sheet reloads the app',
    reporterUserId: 'owner',
    requestToken: 'proof',
    clientLog,
  };

  it.each<Record<string, number> | undefined>([undefined, {}, { bugReportClientLog: 0 }])(
    'still files the report, without the client log, on an older daemon (%j)',
    async (protocolCapabilities) => {
      const { facade, received } = facadeFor(protocolCapabilities);

      await expect(facade.requestMachineBugReport(remoteMachineId, report)).resolves.toMatchObject({
        success: true,
        bugReportId: 'bug-1',
      });
      expect(received[0]).not.toHaveProperty('clientLog');
    }
  );
});

describe('local MCP discovery routing', () => {
  it.each([
    ['local', 1],
    ['local', 2],
    ['encrypted', 1],
    ['encrypted', 2],
    ['ordinary', 0],
    ['ordinary', 1],
  ] as const)(
    'gates configless credentials discovery on %s credentials v%s',
    async (route, version) => {
      const dispatched: unknown[] = [];
      const result = {
        type: 'sorbet/credentials-list',
        credentials: [],
        authenticationMethods: [],
      };
      vi.stubGlobal('window', {
        __LODY_ELECTRON__: true,
        ipc: {
          invoke: async (_channel: string, request: unknown) => {
            dispatched.push(request);
            return { ok: true, result };
          },
        },
      });
      const protocolCapabilities: Record<string, number> =
        route === 'encrypted'
          ? { sorbetCredentialsRemote: version }
          : { sorbetCredentials: version };
      if (route === 'ordinary') {
        protocolCapabilities.sorbetRemoteRpc = 1;
        if (!version) delete protocolCapabilities.sorbetCredentials;
      }
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async () => protocolCapabilities,
        targetRouter: {
          getPlaneForMachine: () => (route === 'local' ? 'local' : 'cloud'),
          resolvePlaneForMachine: async () => (route === 'local' ? 'local' : 'cloud'),
        },
        getMachineRpcClient: async () => {
          throw new Error('Unexpected ordinary RPC');
        },
        requestEncryptedFeature: async (request) => {
          dispatched.push(request);
          return { ok: true, result } as never;
        },
      });
      const pending = facade.requestLocalSorbetCredentials(
        route === 'local' ? localMachineId : remoteMachineId,
        { method: 'sorbet/credentials-list', params: {} }
      );
      if (version === 2) {
        await expect(pending).resolves.toEqual(result);
        expect(dispatched).toEqual([
          expect.objectContaining({ method: 'sorbet/credentials-list', params: {} }),
        ]);
      } else {
        await expect(pending).rejects.toThrow('unsupported');
        expect(dispatched).toEqual([]);
      }
    }
  );

  it.each(['local', 'cloud', 'unsupported'] as const)(
    'limits Sorbet credentials to a capable local target (%s)',
    async (route) => {
      const sent: unknown[] = [];
      vi.stubGlobal('window', {
        __LODY_ELECTRON__: true,
        ipc: {
          invoke: async (_channel: string, request: unknown) => {
            sent.push(request);
            return {
              ok: true,
              result: {
                type: 'sorbet/credentials-list',
                credentials: [{ providerId: 'openai', type: 'oauth' }],
              },
            };
          },
        },
      });
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async (): Promise<MachineProtocolCapabilities> =>
          route === 'unsupported' ? {} : { sorbetCredentials: 1 },
        targetRouter: {
          getPlaneForMachine: () => (route === 'cloud' ? 'cloud' : 'local'),
          resolvePlaneForMachine: async () => (route === 'cloud' ? 'cloud' : 'local'),
        },
        getMachineRpcClient: async () => {
          throw new Error('remote RPC forbidden');
        },
      });
      const promise = facade.requestLocalSorbetCredentials(localMachineId, {
        method: 'sorbet/credentials-list',
        params: { configId: 'config' },
      });
      if (route === 'local') {
        expect(await promise).toEqual({
          type: 'sorbet/credentials-list',
          credentials: [{ providerId: 'openai', type: 'oauth' }],
        });
        expect(sent).toEqual([
          expect.objectContaining({
            machineId: localMachineId,
            workspaceId,
            method: 'sorbet/credentials-list',
            params: { configId: 'config' },
          }),
        ]);
      } else {
        await expect(promise).rejects.toThrow('unsupported on this machine');
        expect(sent).toEqual([]);
      }
    }
  );
  it('keeps Host settings usable on older machines without offering the feedback switch', async () => {
    let version = 1;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => ({ sorbetHostSettingsRemote: version }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected plaintext RPC');
      },
      requestEncryptedFeature: async (request) => {
        if (request.method !== 'sorbet/host-settings-get') throw new Error('Unexpected write');
        if (version === 1 && request.params.includeHarnessFeedback)
          throw new Error('Unknown v1 parameter');
        return {
          ok: true,
          result: {
            type: request.method,
            settings: request.params.includeHarnessFeedback
              ? { harnessFeedback: { enabled: false } }
              : {},
          },
        };
      },
    });
    const read = () =>
      facade.requestLocalSorbetHostSettings(remoteMachineId, {
        method: 'sorbet/host-settings-get',
        params: {},
      });
    expect((await read()).settings).toEqual({});
    await expect(
      facade.requestLocalSorbetHostSettings(remoteMachineId, {
        method: 'sorbet/host-settings-update',
        params: { patch: { harnessFeedback: { enabled: true } } },
      })
    ).rejects.toThrow('unsupported');
    version = 2;
    expect((await read()).settings.harnessFeedback).toEqual({ enabled: false });
  });
  it('gates hostSettings.locale behind protocol v4 and forwards includeLocale only to v4+ daemons', async () => {
    let version = 3;
    const seen: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => ({ sorbetHostSettingsRemote: version }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected plaintext RPC');
      },
      requestEncryptedFeature: async (request) => {
        seen.push({ method: request.method, params: request.params });
        if (request.method === 'sorbet/host-settings-get') {
          if (version < 4 && 'includeLocale' in request.params) {
            throw new Error('Unknown v3 parameter');
          }
          return {
            ok: true,
            result: {
              type: 'sorbet/host-settings-get',
              settings: request.params.includeLocale ? { locale: 'zh' } : {},
            },
          };
        }
        return {
          ok: true,
          result: {
            type: 'sorbet/host-settings-update',
            settings:
              request.method === 'sorbet/host-settings-update' &&
              typeof request.params.patch.locale === 'string'
                ? { locale: request.params.patch.locale }
                : {},
          },
        };
      },
    });

    expect(
      (
        await facade.requestLocalSorbetHostSettings(remoteMachineId, {
          method: 'sorbet/host-settings-get',
          params: {},
        })
      ).settings
    ).toEqual({});
    await expect(
      facade.requestLocalSorbetHostSettings(remoteMachineId, {
        method: 'sorbet/host-settings-update',
        params: { patch: { locale: 'zh' } },
      })
    ).rejects.toThrow('unsupported');
    await expect(
      facade.requestLocalSorbetHostSettings(remoteMachineId, {
        method: 'sorbet/host-settings-update',
        params: { patch: { locale: null } },
      })
    ).rejects.toThrow('unsupported');

    version = 4;
    expect(
      (
        await facade.requestLocalSorbetHostSettings(remoteMachineId, {
          method: 'sorbet/host-settings-get',
          params: {},
        })
      ).settings
    ).toEqual({ locale: 'zh' });
    expect(
      (
        await facade.requestLocalSorbetHostSettings(remoteMachineId, {
          method: 'sorbet/host-settings-update',
          params: { patch: { locale: null } },
        })
      ).settings
    ).toEqual({});
    expect(seen).toEqual([
      { method: 'sorbet/host-settings-get', params: { includeHarnessFeedback: true } },
      {
        method: 'sorbet/host-settings-get',
        params: { includeHarnessFeedback: true, includeLocale: true },
      },
      {
        method: 'sorbet/host-settings-update',
        params: { patch: { locale: null }, includeLocale: true },
      },
    ]);
  });
  it('routes sorbet/plugins-* over E2EE when sorbetPluginsRemote is advertised and refuses older daemons', async () => {
    let caps: Record<string, number> = {};
    const received: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => caps,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected plaintext RPC');
      },
      requestEncryptedFeature: async (request) => {
        received.push(request);
        if (request.method === 'sorbet/plugins-scan') {
          return {
            ok: true,
            result: {
              type: 'sorbet/plugins-scan',
              scan: {
                dataDirectory: '/tmp/sorbet',
                config: {},
                sources: [],
                entries: [],
                diagnostics: [],
              },
            },
          };
        }
        if (request.method === 'sorbet/plugins-config-update') {
          return {
            ok: true,
            result: {
              type: 'sorbet/plugins-config-update',
              config: { discovery: { piUser: false } },
            },
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      },
    });

    await expect(
      facade.requestLocalSorbetPlugins(remoteMachineId, {
        method: 'sorbet/plugins-scan',
        params: {},
      })
    ).rejects.toThrow('unsupported on this machine');
    expect(received).toEqual([]);

    caps = { sorbetPluginsRemote: 1 };
    const scanned = await facade.requestLocalSorbetPlugins(remoteMachineId, {
      method: 'sorbet/plugins-scan',
      params: {},
    });
    expect(scanned.type).toBe('sorbet/plugins-scan');
    await expect(
      facade.requestLocalSorbetPlugins(remoteMachineId, {
        method: 'sorbet/plugins-scan',
        params: { includeCompatibility: true },
      })
    ).rejects.toThrow('unsupported on this machine');
    caps = { sorbetPluginsRemote: 2 };
    const scannedCompat = await facade.requestLocalSorbetPlugins(remoteMachineId, {
      method: 'sorbet/plugins-scan',
      params: { includeCompatibility: true },
    });
    expect(scannedCompat.type).toBe('sorbet/plugins-scan');
    const updated = await facade.requestLocalSorbetPlugins(remoteMachineId, {
      method: 'sorbet/plugins-config-update',
      params: { patch: { discovery: { piUser: false } } },
    });
    expect(updated).toEqual({
      type: 'sorbet/plugins-config-update',
      config: { discovery: { piUser: false } },
    });
    expect(received).toHaveLength(3);
  });
  it('routes sorbet/plugins-entry-configure through sealed machine/sorbet-control on ordinary shared workspaces', async () => {
    const { SorbetRemoteResultEnvelopeSchema } = await import('@lody/shared/local-machine-rpc');
    const nonce = '550e8400-e29b-41d4-a716-446655440099';
    let machineRecipient: Awaited<ReturnType<typeof createRpcSecretRecipient>> | null = null;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => ({
        rpcSecretV2: 1,
        sorbetRemoteRpc: 1,
        sorbetPlugins: 1,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMachineSorbetControl: async (params: {
            action: string;
            requestId: string;
            operationEnvelope?: never;
            responseKey?: never;
          }) => {
            if (params.action === 'prepare') {
              machineRecipient = await createRpcSecretRecipient();
              return {
                type: 'machine/sorbet-control_response',
                machineId: remoteMachineId,
                success: true,
                action: 'prepare',
                requestId: params.requestId,
                runtimeNonce: nonce,
                operationPublicKey: machineRecipient.publicKey,
                expiresAt: Date.now() + 60_000,
              };
            }
            const context = JSON.stringify([
              'machine/sorbet-control',
              workspaceId,
              remoteMachineId,
              params.requestId,
              nonce,
            ]);
            const operation = JSON.parse(
              await machineRecipient!.decrypt(params.operationEnvelope!, context)
            );
            expect(operation).toEqual({
              method: 'sorbet/plugins-entry-configure',
              params: { entryId: 'pi:user:helper', enabled: true },
            });
            return {
              type: 'machine/sorbet-control_response',
              machineId: remoteMachineId,
              success: true,
              action: 'execute',
              requestId: params.requestId,
              runtimeNonce: nonce,
              resultEnvelope: await encryptRpcSecret(
                params.responseKey!,
                JSON.stringify({
                  result: {
                    type: 'sorbet/plugins-entry-configure',
                    config: { entries: { 'pi:user:helper': { enabled: true } } },
                  },
                }),
                context,
                SorbetRemoteResultEnvelopeSchema
              ),
            };
          },
        }) as never,
    });

    const response = await facade.requestLocalSorbetPlugins(remoteMachineId, {
      method: 'sorbet/plugins-entry-configure',
      params: { entryId: 'pi:user:helper', enabled: true },
    });
    expect(response).toEqual({
      type: 'sorbet/plugins-entry-configure',
      config: { entries: { 'pi:user:helper': { enabled: true } } },
    });
  });

  it('requires sorbetProviders v3 for sorbet/providers-update on ordinary remote workspaces', async () => {
    let caps: Record<string, number> = { sorbetRemoteRpc: 1, sorbetProviders: 2 };
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => caps,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected stream RPC before capability check');
      },
    });

    await expect(
      facade.requestLocalSorbetProviders(remoteMachineId, {
        method: 'sorbet/providers-update',
        params: {
          configId: 'cfg-1' as never,
          providerId: 'gateway',
          provider: {
            name: 'Gateway',
            protocol: 'openai-completions',
            baseUrl: 'https://example.test/v1',
          },
        },
      })
    ).rejects.toThrow('Sorbet custom providers are unsupported on this machine.');

    caps = { sorbetRemoteRpc: 1 };
    await expect(
      facade.requestLocalSorbetProviders(remoteMachineId, {
        method: 'sorbet/providers-list',
        params: { configId: 'cfg-1' as never },
      })
    ).rejects.toThrow('Sorbet custom providers are unsupported on this machine.');
  });
  it.each(['sorbet/credentials-list', 'sorbet/credentials-logout'] as const)(
    'routes remote %s only through encrypted feature RPC',
    async (method) => {
      const received: unknown[] = [];
      const base = {
        workspaceId,
        getMachineProtocolCapabilities: async () => ({ sorbetCredentialsRemote: 1 }),
        targetRouter: {
          getPlaneForMachine: () => 'cloud' as const,
          resolvePlaneForMachine: async () => 'cloud' as const,
        },
        getMachineRpcClient: async () => {
          throw new Error('plaintext RPC forbidden');
        },
      };
      const request =
        method === 'sorbet/credentials-list'
          ? ({ method, params: { configId: 'config' } } as const)
          : ({ method, params: { configId: 'config', providerId: 'openai' } } as const);
      const facade = createWorkspaceMachineRpcFacade({
        ...base,
        requestEncryptedFeature: async (value) => {
          received.push(value);
          return {
            ok: true,
            result:
              method === 'sorbet/credentials-list'
                ? { type: method, credentials: [] }
                : { type: method },
          };
        },
      });
      expect(await facade.requestLocalSorbetCredentials(remoteMachineId, request)).toMatchObject({
        type: method,
      });
      expect(received).toEqual([
        expect.objectContaining({ ...request, machineId: remoteMachineId, workspaceId }),
      ]);
      await expect(
        createWorkspaceMachineRpcFacade(base).requestLocalSorbetCredentials(
          remoteMachineId,
          request
        )
      ).rejects.toThrow('transport unavailable');
      await expect(
        createWorkspaceMachineRpcFacade({
          ...base,
          getMachineProtocolCapabilities: async () => ({ sorbetCredentials: 1 }),
          requestEncryptedFeature: async () => {
            throw new Error('should not send');
          },
        }).requestLocalSorbetCredentials(remoteMachineId, request)
      ).rejects.toThrow('unsupported');
    }
  );
  const server = {
    id: 'test' as McpServerId,
    name: 'Test',
    transport: 'stdio' as const,
    connection: { transport: 'stdio' as const, command: 'synthetic' },
    createdAt: 1,
    updatedAt: 1,
  };
  it.each(['local', 'cloud', 'unsupported'] as const)(
    'keeps authentication configuration on the supported local route (%s)',
    async (route) => {
      const sent: unknown[] = [];
      vi.stubGlobal('window', {
        __LODY_ELECTRON__: true,
        ipc: {
          invoke: async (_channel: string, request: unknown) => {
            sent.push(request);
            return {
              ok: true,
              result: { type: 'mcp/authentication', status: 'authorized', hasCredentials: true },
            };
          },
        },
      });
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        getMachineProtocolCapabilities: async () =>
          route === 'unsupported' ? undefined : CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        targetRouter: {
          getPlaneForMachine: () => (route === 'cloud' ? 'cloud' : 'local'),
          resolvePlaneForMachine: async () => (route === 'cloud' ? 'cloud' : 'local'),
        },
        getMachineRpcClient: async () => {
          throw new Error('Authentication must never reach remote RPC');
        },
      });
      const request = facade.requestLocalMcpAuthentication(localMachineId, {
        server,
        action: 'configure',
        requesterUserId: 'owner',
        authentication: { mode: 'manual', bearerToken: 'synthetic-private-token' },
      });
      if (route === 'local') {
        expect(await request).toMatchObject({ status: 'authorized', hasCredentials: true });
        expect(sent).toEqual([
          expect.objectContaining({
            method: 'mcp/authentication',
            workspaceId,
            params: expect.objectContaining({
              authentication: { mode: 'manual', bearerToken: 'synthetic-private-token' },
            }),
          }),
        ]);
      } else {
        await expect(request).rejects.toThrow('requires a supported local daemon');
        expect(sent).toEqual([]);
      }
    }
  );
});

describe('memory provider routing', () => {
  const request = { action: 'list', providerId: 'nowledge-mem' } as const;
  const inventory = {
    type: 'machine/memory',
    status: 'ready',
    memories: [{ id: 'reviewer', name: 'Reviewer' }],
  } as const;
  it('returns local failure without falling back to a remote machine', async () => {
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async () => ({ ok: false, error: 'local service unavailable' }),
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineRpcClient: async () => {
        throw new Error('Unexpected remote RPC');
      },
    });
    await expect(facade.requestMemoryProvider(localMachineId, request)).resolves.toMatchObject({
      status: 'error',
      error: 'local service unavailable',
      memories: [],
    });
  });
  it.each([
    [4, true],
    [3, false],
  ])('sends a fresh read to a v%i memory daemon only if it accepts one', async (version, kept) => {
    const received: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => ({
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        memoryProviders: version,
      }),
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestMemoryProvider: async (params: unknown) => {
            received.push(params);
            return inventory;
          },
        }) as never,
    });
    const fresh = { action: 'list', providerId: 'powercontext', fresh: true } as const;
    await expect(facade.requestMemoryProvider(remoteMachineId, fresh)).resolves.toEqual(inventory);
    expect(received).toEqual([kept ? fresh : { action: 'list', providerId: 'powercontext' }]);
  });
});

it.each<MachineProtocolCapabilities>([{ operationInbox: 1 }, {}])(
  'marks UI dispatch as human only for compatible Inbox machines (%j)',
  async (caps) => {
    const received: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => caps,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestSessionDispatchTurn: async (input: unknown) => {
            received.push(input);
            return {
              type: 'session/dispatch-turn_response',
              sessionId,
              userTurnId: 'new-human',
              accepted: true,
              disposition: 'accepted',
            };
          },
        }) as never,
    });
    expect(
      await facade.requestSessionDispatchTurn(remoteMachineId, {
        sessionId,
        userTurnId: 'new-human',
        userId: 'human',
        timestamp: '2026-10-12T00:00:00Z',
        inputConfig: { prompt: 'current request' },
      })
    ).toMatchObject({ accepted: true });
    expect(received).toEqual([
      {
        sessionId,
        userTurnId: 'new-human',
        userId: 'human',
        timestamp: '2026-10-12T00:00:00Z',
        inputConfig: { prompt: 'current request' },
        timeoutMs: 15000,
        ...('operationInbox' in caps ? { inputOrigin: 'human' } : {}),
      },
    ]);
  }
);

describe('encrypted file and preview routing', () => {
  it('creates, observes, renews and revokes the protected preview with no local agent or ordinary proof', async () => {
    let connection: import('@lody/shared').PreviewConnection | undefined;
    let role: 'read' | 'write' = 'write';
    const target = {
      protocol: 'http' as const,
      host: '127.0.0.1',
      port: 5173,
      path: '/selected?tab=1',
    };
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      protectedCodeCollabRole: () => role,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('ordinary RPC must stay closed');
      },
      requestEncryptedFeature: async (request) => {
        expect(request.workspaceId).toBe(workspaceId);
        expect(request.machineId).toBe(remoteMachineId);
        expect(request.params).toMatchObject({ sessionId, requestedByUserId: 'owner' });
        expect(request.params).not.toHaveProperty('proof');
        if (request.method === 'session/preview-create') {
          expect(request.params).toMatchObject({
            target,
            approval: { confirmedByUserId: 'owner', target },
          });
          connection = {
            status: 'active',
            endpointId: 'protected-preview',
            target,
            updatedAt: 1,
            publicUrl: 'https://protected.trycloudflare.com/?__lody_preview_token=synthetic',
          };
        } else if (request.method === 'session/preview-revoke')
          connection = { status: 'closed', target, updatedAt: 3, closedReason: 'revoked' };
        else if (request.method === 'session/preview-status' && request.params.renewEndpointId) {
          expect(request.params.renewEndpointId).toBe('protected-preview');
          connection = { ...connection!, updatedAt: 2 };
        }
        return {
          ok: true,
          result: { type: request.method + '_response', sessionId, success: true, connection },
        } as never;
      },
    });
    const approval = {
      target,
      targetClass: 'loopback' as const,
      source: 'share_action' as const,
      confirmedByUserId: 'owner',
      confirmedAt: 1,
    };
    expect(
      await facade.requestSessionPreviewCreate(
        remoteMachineId,
        sessionId,
        'owner',
        target,
        approval
      )
    ).toMatchObject({ success: true, connection: { status: 'active', target } });
    expect(
      await facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner', {
        renewEndpointId: 'protected-preview',
      })
    ).toMatchObject({ success: true, connection: { updatedAt: 2 } });
    role = 'read';
    expect(
      await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'owner')
    ).toMatchObject({ success: false });
    expect(connection?.status).toBe('active');
    role = 'write';
    expect(
      await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'owner')
    ).toMatchObject({ success: true, connection: { status: 'closed', closedReason: 'revoked' } });
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
  });

  it('omits stopProcess on ordinary preview revoke and signs stopProcess: true only when explicitly requested', async () => {
    const runtimeNonce = '00000000-0000-4000-8000-000000000009';
    const rpcRevoke = vi.fn(async () => ({
      type: 'session/preview-revoke_response' as const,
      sessionId,
      success: true,
    }));
    vi.mocked(mintPreviewControlProof).mockImplementation(async (intent) => ({
      runtimeNonce: intent.runtimeNonce,
      requestId: intent.requestId,
      requestToken: 'tok-revoke',
    }));
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getSessionToken: () => 'test-login-token',
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () =>
        ({
          requestPreviewControl: async () => ({ success: true, runtimeNonce }),
          requestSessionPreviewRevoke: rpcRevoke,
        }) as never,
    });

    await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'owner', {
      reason: 'user_revoked',
    });
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
    expect(rpcRevoke).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ stopProcess: expect.anything(), proof: expect.anything() })
    );

    await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'owner', {
      reason: 'user_revoked',
      stopProcess: true,
    });
    expect(mintPreviewControlProof).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: { action: 'revoke', stopProcess: true } }),
      'test-login-token'
    );
    expect(rpcRevoke).toHaveBeenLastCalledWith(expect.objectContaining({ stopProcess: true }));
  });

  it('forks an encrypted session through the protected feature channel, never ordinary RPC', async () => {
    const spec = {
      sourceSessionId: sessionId,
      sourceTurnId: 'turn-1',
      targetSessionId: '00000000-0000-4000-8000-0000000000f2' as SessionId,
      requestedByUserId: 'owner',
      targetContext: { kind: 'shared' as const },
    };
    const requests: unknown[] = [];
    const facade = (
      requestEncryptedFeature?: WorkspaceMachineRpcFacadeDeps['requestEncryptedFeature'],
      capabilities: Record<string, number> = {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        e2eeSessionFork: 1,
      }
    ) =>
      createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent: true,
        getMachineProtocolCapabilities: async () => capabilities,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () => {
          throw new Error('e2ee_rpc_unavailable');
        },
        ...(requestEncryptedFeature ? { requestEncryptedFeature } : {}),
      });
    const forked = await facade(async (request) => {
      requests.push(request);
      return {
        ok: true,
        result: {
          type: 'session/fork_response',
          sourceSessionId: spec.sourceSessionId,
          targetSessionId: spec.targetSessionId,
          success: true,
          disposition: 'completed',
          partial: false,
          warnings: [],
        },
      } as never;
    }).requestSessionFork(remoteMachineId, spec);
    expect(forked).toMatchObject({ success: true, targetSessionId: spec.targetSessionId });
    expect(requests).toEqual([
      {
        machineId: remoteMachineId,
        workspaceId,
        method: 'session/fork',
        params: spec,
        timeoutMs: 120_000,
      },
    ]);
    expect(isE2eeFeatureMethod('session/fork')).toBe(true);

    // The machine's sharing refusal is an access answer, not a transport error to retry.
    expect(
      await facade(
        async () =>
          ({
            ok: false,
            code: 'e2ee_machine_not_shared',
            error: 'This machine or one of its projects is not shared with you.',
          }) as never
      ).requestSessionFork(remoteMachineId, spec)
    ).toMatchObject({
      success: false,
      error: {
        code: 'MACHINE_ACCESS_DENIED',
        message: 'This machine or one of its projects is not shared with you.',
      },
    });
    const rejected = await facade(
      async () => ({ ok: false, error: 'Fork access verification denied.' }) as never
    ).requestSessionFork(remoteMachineId, spec);
    expect(rejected).toMatchObject({
      success: false,
      error: { message: 'Fork access verification denied.' },
    });
    expect(await facade().requestSessionFork(remoteMachineId, spec)).toMatchObject({
      success: false,
      error: { message: 'e2ee_feature_unavailable' },
    });
    // An older machine drops the unknown method without replying: refuse at once, unsigned.
    const unsigned: unknown[] = [];
    expect(
      await facade(async (request) => {
        unsigned.push(request);
        return { ok: true } as never;
      }, CURRENT_MACHINE_PROTOCOL_CAPABILITIES).requestSessionFork(remoteMachineId, spec)
    ).toMatchObject({ success: false, error: { code: 'FORK_UNAVAILABLE' } });
    expect(unsigned).toEqual([]);
  });

  it('routes verified cloud controls through desktop once and preserves ordinary and encrypted routes', async () => {
    const routes: string[] = [];
    const steer = {
      sessionId,
      expectedTurnId: 'turn',
      userTurnId: 'u',
      userId: 'owner',
      timestamp: '2026-12-01T00:00:00Z',
      inputConfig: { prompt: 'change direction' },
    };
    const facade = (verifiedSessionControl: number, protectedContent = false) =>
      createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent,
        targetRouter: cloudTargetRouter,
        getMachineProtocolCapabilities: async () => ({ verifiedSessionControl }),
        desktopSessionControl: async (request) => {
          routes.push(request.method);
          if (request.method === 'session/steer') return { ok: false as const, error: 'refused' };
          return {
            ok: true as const,
            result: {
              type: 'session/cancel_response' as const,
              sessionId,
              success: request.params.pauseInbox === false,
            },
          };
        },
        getMachineRpcClient: async () =>
          ({
            requestSessionCancel: async () => {
              routes.push('streams');
              return null;
            },
          }) as never,
      });
    const desktop = facade(1);
    expect(
      await desktop.requestSessionCancel(remoteMachineId, sessionId, 'turn', { pauseInbox: false })
    ).toMatchObject({ success: true });
    expect(await desktop.requestSessionSteer(remoteMachineId, steer)).toMatchObject({
      applied: false,
      disposition: 'error',
      error: 'refused',
    });
    await facade(0).requestSessionCancel(remoteMachineId, sessionId, 'turn');
    await facade(1, true).requestSessionCancel(remoteMachineId, sessionId, 'turn');
    expect(routes).toEqual(['session/cancel', 'session/steer', 'streams', 'streams']);
  });

  it('refuses an encrypted steer before sending when no encrypted channel exists', async () => {
    const steer = {
      sessionId,
      expectedTurnId: 'assistant-1',
      userTurnId: 'user-2',
      userId: 'owner',
      timestamp: '2026-11-13T00:00:00.000Z',
      inputConfig: { prompt: 'SYNTHETIC_STEER' } as never,
    };
    const sent: unknown[] = [];
    const facade = (capabilities: Record<string, number>, feature: boolean) =>
      createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent: true,
        getMachineProtocolCapabilities: async () => capabilities,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () =>
          ({
            requestSessionSteer: async (args: unknown) => {
              sent.push(args);
              return {
                type: 'session/steer_response',
                sessionId,
                userTurnId: 'user-2',
                applied: true,
                disposition: 'applied',
              };
            },
          }) as never,
        ...(feature ? { requestEncryptedFeature: async () => ({ ok: false, error: 'x' }) } : {}),
      });
    expect(
      await facade(
        { ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES, e2eeRemoteControl: 1 },
        false
      ).requestSessionSteer(remoteMachineId, steer)
    ).toMatchObject({ applied: false, disposition: 'unsupported' });
    expect(sent).toEqual([]);
    expect(
      await facade(
        { ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES, e2eeRemoteControl: 1 },
        true
      ).requestSessionSteer(remoteMachineId, steer)
    ).toMatchObject({ applied: true });
    expect(sent).toHaveLength(1);
  });

  it('offers remote encrypted steer whenever encrypted RPC and machine e2eeRemoteControl are available', () => {
    const machine = {
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        e2eeRemoteControl: 1,
      },
    };
    const available = (overrides: Partial<Parameters<typeof encryptedRemoteSteerAvailable>[0]>) =>
      encryptedRemoteSteerAvailable({
        contentMode: 'e2ee',
        protectedRpcAvailable: true,
        machine,
        ...overrides,
      });
    expect(available({})).toBe(true);
    // Requires encrypted feature RPC on this client runtime.
    expect(available({ protectedRpcAvailable: false })).toBe(false);
    expect(available({ protectedRpcAvailable: undefined })).toBe(false);
    // An older machine without e2eeRemoteControl refuses encrypted steer before signing.
    const { e2eeRemoteControl: _omitRemoteControl, ...withoutRemoteControl } =
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES;
    expect(
      available({
        machine: {
          protocolCapabilities: withoutRemoteControl,
        },
      })
    ).toBe(false);
    expect(available({ machine: undefined })).toBe(false);
    // Ordinary workspaces keep their existing RPC gate.
    expect(available({ contentMode: 'plaintext' })).toBe(false);
  });

  it('offers remote encrypted edit and resend only to an updated machine owner', () => {
    const machine = {
      ownerUserId: 'owner-account',
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        e2eeSessionEditAndResend: 1,
      },
    };
    const available = (
      overrides: Partial<Parameters<typeof encryptedRemoteEditAndResendAvailable>[0]>
    ) =>
      encryptedRemoteEditAndResendAvailable({
        contentMode: 'e2ee',
        accountId: 'owner-account',
        machine,
        ...overrides,
      });
    expect(available({})).toBe(true);
    // A member's edit would be signed by the machine and could run only as its owner.
    expect(available({ accountId: 'member-account' })).toBe(false);
    // An older machine drops the method without answering.
    expect(
      available({
        machine: { ...machine, protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
      })
    ).toBe(false);
    expect(available({ machine: undefined })).toBe(false);
    expect(available({ accountId: null })).toBe(false);
    // Ordinary workspaces keep their existing RPC gate.
    expect(available({ contentMode: 'plaintext' })).toBe(false);
  });

  it('edits and resends an encrypted message through the protected feature channel, never ordinary RPC', async () => {
    const spec = {
      sessionId,
      expectedUserTurnId: 'user-2',
      replacementUserTurnId: 'user-3',
      requestedByUserId: 'owner',
      timestamp: '2026-11-13T00:00:00.000Z',
      inputConfig: { prompt: 'edited' },
    };
    const requests: unknown[] = [];
    const facade = (
      requestEncryptedFeature?: WorkspaceMachineRpcFacadeDeps['requestEncryptedFeature'],
      capabilities: Record<string, number> = {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        e2eeSessionEditAndResend: 1,
      }
    ) =>
      createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent: true,
        getMachineProtocolCapabilities: async () => capabilities,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () => {
          throw new Error('e2ee_rpc_unavailable');
        },
        ...(requestEncryptedFeature ? { requestEncryptedFeature } : {}),
      });
    const resent = await facade(async (request) => {
      requests.push(request);
      return {
        ok: true,
        result: {
          type: 'session/edit-and-resend_response',
          sessionId,
          replacementUserTurnId: spec.replacementUserTurnId,
          success: true,
        },
      } as never;
    }).requestSessionEditAndResend(remoteMachineId, spec);
    expect(resent).toMatchObject({ success: true });
    expect(requests).toEqual([
      {
        machineId: remoteMachineId,
        workspaceId,
        method: 'session/edit-and-resend',
        params: spec,
        timeoutMs: 120_000,
      },
    ]);
    expect(isE2eeFeatureMethod('session/edit-and-resend')).toBe(true);
    expect(await facade().requestSessionEditAndResend(remoteMachineId, spec)).toMatchObject({
      success: false,
      error: { message: 'e2ee_feature_unavailable' },
    });
    const unsigned: unknown[] = [];
    expect(
      await facade(async (request) => {
        unsigned.push(request);
        return { ok: true } as never;
      }, CURRENT_MACHINE_PROTOCOL_CAPABILITIES).requestSessionEditAndResend(remoteMachineId, spec)
    ).toMatchObject({ success: false });
    expect(unsigned).toEqual([]);
  });

  it.each(['create', 'status', 'revoke'] as const)(
    'never falls back to ordinary preview proof without a protected host: %s',
    async (operation) => {
      const ordinary: string[] = [];
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent: true,
        protectedCodeCollabRole: () => 'write',
        getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () => {
          ordinary.push('opened');
          throw new Error('ordinary preview opened');
        },
      });
      const target = { protocol: 'http' as const, host: '127.0.0.1', port: 5173, path: '/' };
      const response =
        operation === 'create'
          ? await facade.requestSessionPreviewCreate(remoteMachineId, sessionId, 'owner', target, {
              target,
              targetClass: 'loopback',
              source: 'share_action',
              confirmedByUserId: 'owner',
              confirmedAt: 1,
            })
          : operation === 'status'
            ? await facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner')
            : await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'owner');
      expect(response).toMatchObject({ success: false });
      expect(ordinary).toEqual([]);
    }
  );
  it.each(['create', 'status', 'revoke'] as const)(
    'refuses a verified non-writer before signing preview control: %s',
    async (operation) => {
      const transmitted: unknown[] = [];
      const facade = createWorkspaceMachineRpcFacade({
        workspaceId,
        protectedContent: true,
        protectedCodeCollabRole: () => 'read',
        getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        targetRouter: {
          getPlaneForMachine: () => 'cloud',
          resolvePlaneForMachine: async () => 'cloud',
        },
        getMachineRpcClient: async () => {
          throw new Error('ordinary preview must stay closed');
        },
        requestEncryptedFeature: async (request) => {
          transmitted.push(request);
          return { ok: true, result: { success: true } } as never;
        },
      });
      const target = { protocol: 'http' as const, host: '127.0.0.1', port: 5173, path: '/' };
      const response =
        operation === 'create'
          ? await facade.requestSessionPreviewCreate(remoteMachineId, sessionId, 'guest', target, {
              target,
              targetClass: 'loopback',
              source: 'share_action',
              confirmedByUserId: 'guest',
              confirmedAt: 1,
            })
          : operation === 'status'
            ? await facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'guest')
            : await facade.requestSessionPreviewRevoke(remoteMachineId, sessionId, 'guest');
      expect(response).toMatchObject({ success: false });
      expect(transmitted).toEqual([]);
    }
  );

  it('uses protected RPC for file contents and preview control without opening the ordinary RPC client', async () => {
    const results = new Map<string, unknown>();
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('plaintext RPC must stay closed');
      },
      requestEncryptedFeature: async (request) => {
        expect(request.workspaceId).toBe(workspaceId);
        expect(request.machineId).toBe(remoteMachineId);
        results.set(request.method, request.params);
        if (request.method === 'code-collab/open-text')
          return {
            ok: true,
            result: {
              status: 'ok',
              path: 'private.ts',
              digest: 'sha256:' + '11'.repeat(32),
              text: { encoding: 'plain', text: 'private text', rawBytes: 12 },
            },
          };
        if (request.method === 'session/preview-status')
          return {
            ok: true,
            result: {
              type: 'session/preview-status_response',
              sessionId,
              success: true,
            },
          };
        throw new Error('unexpected feature');
      },
    });
    expect(
      await facade.requestCodeCollabOpenText(
        remoteMachineId,
        { sessionId, path: 'private.ts' },
        { ownerSessionId: 'parent' }
      )
    ).toMatchObject({ status: 'ok', text: { text: 'private text' } });
    expect(
      await facade.requestSessionPreviewStatus(remoteMachineId, sessionId, 'owner', {
        renewEndpointId: 'endpoint',
      })
    ).toMatchObject({ success: true });
    expect(results.get('session/preview-status')).toMatchObject({ renewEndpointId: 'endpoint' });
  });
});

it('keeps encrypted same-machine Code Collab on local IPC even when its document plane is cloud-only', async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('window', {
    __LODY_ELECTRON__: true,
    ipc: {
      invoke: async (
        channel: string,
        request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest
      ) => {
        expect(channel).toBe('machineRpc.send');
        if (request.method !== 'code-collab/save-text' || request.params.text.encoding !== 'plain')
          throw new Error('unexpected request');
        saved.set(request.params.path, request.params.text.text);
        return { ok: true, result: { status: 'ok' } };
      },
    },
  });
  const facade = createWorkspaceMachineRpcFacade({
    workspaceId,
    getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    targetRouter: {
      getPlaneForMachine: () => 'cloud',
      resolvePlaneForMachine: async () => 'cloud',
    },
    isLocalControlMachine: (machine) => machine === localMachineId,
    getMachineRpcClient: async () => {
      throw new Error('plaintext network must stay closed');
    },
    requestEncryptedFeature: async () => {
      throw new Error('same-machine controls must remain offline');
    },
  });
  await facade.requestCodeCollabSaveText(localMachineId, {
    sessionId,
    requestedByUserId: 'owner',
    path: 'private.ts',
    baseDigest: 'sha256:' + '11'.repeat(32),
    text: { encoding: 'plain', text: 'local edit', rawBytes: 10 },
  });
  expect(saved.get('private.ts')).toBe('local edit');
});

it('keeps encrypted same-machine project directories on local IPC', async () => {
  const controlRequests: Array<{ type: string; machineId: string; workspaceId: string }> = [];
  const remoteMachines: string[] = [];
  vi.stubGlobal('window', {
    __LODY_ELECTRON__: true,
    ipc: {
      invoke: async (channel: string, request: { type: string; absolutePath?: string }) => {
        expect(channel).toBe('localProjects.control');
        controlRequests.push(request as { type: string; machineId: string; workspaceId: string });
        return {
          ok: true,
          type: request.type,
          result:
            request.type === 'local-project/browse-dir'
              ? { path: request.absolutePath, parentPath: '/', entries: [], truncated: false }
              : { path: '/project/new' },
        };
      },
    },
  });
  const facade = createWorkspaceMachineRpcFacade({
    workspaceId,
    protectedContent: true,
    getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    targetRouter: cloudTargetRouter,
    isLocalControlMachine: (machine) => machine === localMachineId,
    getMachineRpcClient: async (machineId) => {
      expect(machineId).toBe(remoteMachineId);
      remoteMachines.push(machineId);
      return {
        requestLocalProjectControl: async () => ({
          ok: true,
          type: 'local-project/browse-dir',
          result: { path: '/remote', parentPath: '/', entries: [], truncated: false },
        }),
      } as never;
    },
  });

  await expect(
    facade.requestLocalProjectControl({
      type: 'local-project/browse-dir',
      machineId: localMachineId,
      workspaceId,
      absolutePath: '/project',
    })
  ).resolves.toMatchObject({
    ok: true,
    type: 'local-project/browse-dir',
    result: { path: '/project' },
  });
  await expect(
    facade.requestLocalProjectControl({
      type: 'local-project/create-directory',
      machineId: localMachineId,
      workspaceId,
      parentPath: '/project',
      name: 'new',
    })
  ).resolves.toMatchObject({
    ok: true,
    type: 'local-project/create-directory',
    result: { path: '/project/new' },
  });
  expect(controlRequests).toMatchObject([
    { type: 'local-project/browse-dir', machineId: localMachineId, workspaceId },
    { type: 'local-project/create-directory', machineId: localMachineId, workspaceId },
  ]);

  await expect(
    facade.requestLocalProjectControl({
      type: 'local-project/browse-dir',
      machineId: remoteMachineId,
      workspaceId,
      absolutePath: '/remote',
    })
  ).resolves.toMatchObject({
    ok: true,
    type: 'local-project/browse-dir',
    result: { path: '/remote' },
  });
  expect(remoteMachines).toEqual([remoteMachineId]);

  const plaintextFacade = createWorkspaceMachineRpcFacade({
    workspaceId,
    getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    targetRouter: {
      getPlaneForMachine: () => 'local',
      resolvePlaneForMachine: async () => 'local',
    },
    getMachineRpcClient: async () => {
      throw Error('plaintext local project control must not use RPC');
    },
  });
  await expect(
    plaintextFacade.requestLocalProjectControl({
      type: 'local-project/browse-dir',
      machineId: localMachineId,
      workspaceId,
      absolutePath: '/plaintext',
    })
  ).resolves.toMatchObject({
    ok: true,
    type: 'local-project/browse-dir',
    result: { path: '/plaintext' },
  });
  expect(controlRequests).toHaveLength(3);
});

describe('encrypted remote files from a browser or mobile device', () => {
  const digestOf = (text: string) =>
    `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}` as const;

  /** Synthetic receiving machine: answers only after the protected feature boundary. */
  function encryptedMachine(initial: Record<string, string>) {
    const files = new Map(Object.entries(initial));
    const methods: string[] = [];
    const requestEncryptedFeature = async (request: LocalMachineRpcRequest) => {
      methods.push(request.method);
      if (request.workspaceId !== workspaceId || request.machineId !== remoteMachineId)
        return { ok: false as const, error: 'wrong target' };
      const params = request.params as Record<string, unknown>;
      const path = String(params.path);
      if (request.method === 'file/preview') {
        const text = files.get(path);
        if (text === undefined)
          return { ok: true as const, result: { status: 'error', v: 3, code: 'file_not_found' } };
        return {
          ok: true as const,
          result: {
            status: 'ok',
            v: 3,
            path,
            digest: digestOf(text),
            kind: 'text',
            sizeBytes: text.length,
            content: { encoding: 'utf8-plain', text, rawBytes: text.length },
          },
        };
      }
      if (request.method === 'code-collab/refresh-text') {
        const text = files.get(path) ?? '';
        if (params.digest === digestOf(text))
          return {
            ok: true as const,
            result: { status: 'up_to_date', path, digest: digestOf(text) },
          };
        return {
          ok: true as const,
          result: {
            status: 'updated',
            path,
            digest: digestOf(text),
            text: { encoding: 'plain', text, rawBytes: text.length },
          },
        };
      }
      if (request.method === 'code-collab/save-text') {
        const current = files.get(path) ?? '';
        const payload = params.text as { encoding: string; text: string; rawBytes: number };
        if (params.baseDigest !== digestOf(current))
          return {
            ok: true as const,
            result: {
              status: 'conflict',
              reason: 'digest_mismatch',
              path,
              baseDigest: params.baseDigest,
              diskDigest: digestOf(current),
              diskText: { encoding: 'plain', text: current, rawBytes: current.length },
            },
          };
        files.set(path, payload.text);
        return {
          ok: true as const,
          result: {
            status: 'ok',
            path,
            digest: digestOf(payload.text),
            rawBytes: payload.rawBytes,
          },
        };
      }
      return { ok: true as const, result: { status: 'error', code: 'transient_io' } };
    };
    return { files, methods, requestEncryptedFeature };
  }

  const encryptedFacade = (
    machine: ReturnType<typeof encryptedMachine> | null,
    role: () => 'read' | 'write' = () => 'write'
  ) =>
    createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      protectedCodeCollabRole: role,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('plaintext RPC must stay closed');
      },
      ...(machine
        ? {
            requestEncryptedFeature:
              machine.requestEncryptedFeature as WorkspaceMachineRpcFacadeDeps['requestEncryptedFeature'],
          }
        : {}),
    });

  const providerFor = (facade: ReturnType<typeof encryptedFacade>, role: 'read' | 'write') =>
    new CodeCollabSessionFileProvider({
      role,
      fileTree: { 'src/app.ts': true },
      runtime: {
        sessionId,
        previewFile: (path, knownDigest) =>
          facade.requestFilePreview(
            remoteMachineId,
            { sessionId, path, ...(knownDigest === undefined ? {} : { knownDigest }) },
            { ownerSessionId: sessionId }
          ),
        openText: (path) => facade.requestCodeCollabOpenText(remoteMachineId, { sessionId, path }),
        refreshText: (path, digest) =>
          facade.requestCodeCollabRefreshText(remoteMachineId, { sessionId, path, digest }),
        saveText: (path, baseDigest, text, format) =>
          facade.requestCodeCollabSaveText(remoteMachineId, {
            sessionId,
            requestedByUserId: 'owner',
            path,
            baseDigest,
            text,
            ...(format === undefined ? {} : { format }),
          }),
        openCurrentDiff: (path) =>
          facade.requestCodeCollabOpenCurrentDiff(remoteMachineId, { sessionId, path }),
        openAllChangesDiff: () =>
          facade.requestCodeCollabOpenAllChangesDiff(remoteMachineId, { sessionId }),
        openTurnDiff: (path, turnId) =>
          facade.requestCodeCollabOpenTurnDiff(remoteMachineId, { sessionId, path, turnId }),
        initDirectory: (path) =>
          facade.requestCodeCollabInitDirectory(remoteMachineId, { sessionId, path }),
        lspDefinition: async () => ({ status: 'unsupported', code: 'lsp_not_wired' }),
        lspReferences: async () => ({ status: 'unsupported', code: 'lsp_not_wired' }),
      },
    });

  it('saves through the protected channel and reads the same bytes back on another device', async () => {
    const machine = encryptedMachine({ 'src/app.ts': 'one\n' });
    const editor = providerFor(encryptedFacade(machine), 'write');
    expect(await editor.openFile('src/app.ts')).toMatchObject({
      status: 'ready',
      snapshot: { text: 'one\n' },
    });
    expect(await editor.saveText('src/app.ts', 'two\n')).toMatchObject({ status: 'ready' });
    expect(machine.files.get('src/app.ts')).toBe('two\n');
    // Our own save is not an external change, and a fresh reader sees the saved bytes.
    expect(await editor.checkTextChanged('src/app.ts')).toMatchObject({ status: 'up_to_date' });
    const reader = providerFor(encryptedFacade(machine), 'write');
    expect(await reader.openFile('src/app.ts')).toMatchObject({
      status: 'ready',
      snapshot: { text: 'two\n' },
    });
  });

  it('refuses Guest writes and legacy diff actions before signing, while reads stay available', async () => {
    let role: 'read' | 'write' = 'write';
    const machine = encryptedMachine({ 'src/app.ts': 'one\n' });
    const facade = encryptedFacade(machine, () => role);
    const guest = providerFor(facade, 'read');
    await guest.openFile('src/app.ts');
    // A demotion observed after the provider was created still fences the next write.
    role = 'read';
    machine.methods.length = 0;
    const save = await facade.requestCodeCollabSaveText(remoteMachineId, {
      sessionId,
      requestedByUserId: 'guest',
      path: 'src/app.ts',
      baseDigest: digestOf('one\n'),
      text: { encoding: 'plain', text: 'guest\n', rawBytes: 6 },
    });
    const denied = {
      status: 'error',
      code: 'permission_denied',
      retryable: false,
      message:
        "Guests can view a shared session's changes read-only, but cannot save, load folders or open change history.",
    };
    expect(save).toEqual(denied);
    expect(
      await facade.requestCodeCollabOpenCurrentDiff(remoteMachineId, {
        sessionId,
        path: 'src/app.ts',
      })
    ).toEqual(denied);
    expect(
      await facade.requestCodeCollabOpenAllChangesDiff(remoteMachineId, { sessionId })
    ).toEqual(denied);
    expect(
      await facade.requestCodeCollabOpenTurnDiff(remoteMachineId, {
        sessionId,
        path: 'src/app.ts',
        turnId: 'turn-1',
      })
    ).toEqual(denied);
    expect(machine.methods).toEqual([]);
    expect(machine.files.get('src/app.ts')).toBe('one\n');
    expect(await guest.openFile('src/app.ts')).toMatchObject({
      status: 'ready',
      snapshot: { text: 'one\n' },
    });
    expect(machine.methods).toEqual(['file/preview']);
  });

  it('keeps file entry points unavailable, not retryable, when the host has no protected RPC', async () => {
    const facade = encryptedFacade(null);
    const unavailable = {
      status: 'error',
      code: 'permission_denied',
      retryable: false,
      message: 'Encrypted workspaces do not yet support remote machine operations.',
    };
    expect(
      await facade.requestCodeCollabSaveText(remoteMachineId, {
        sessionId,
        requestedByUserId: 'owner',
        path: 'src/app.ts',
        baseDigest: digestOf('one\n'),
        text: { encoding: 'plain', text: 'x', rawBytes: 1 },
      })
    ).toEqual(unavailable);
    expect(
      await facade.requestCodeCollabOpenText(remoteMachineId, { sessionId, path: 'src/app.ts' })
    ).toEqual(unavailable);
    expect(
      await facade.requestFilePreview(remoteMachineId, { sessionId, path: 'src/app.ts' })
    ).toMatchObject({
      status: 'error',
      code: 'permission_denied',
      retryable: false,
      message: unavailable.message,
    });
  });
});

it.each(['ios-simulator', 'android-emulator'] as const)(
  'routes encrypted remote %s previews without ordinary RPC or preview proof',
  async (platform) => {
    const requests: unknown[] = [];
    let access: 'write' | 'read' = 'write';
    let outcome: unknown = {
      type: `${platform}/control_response`,
      sessionId,
      success: true,
      preview: {
        operationId: 'operation',
        ...(platform === 'ios-simulator'
          ? { udid: '00000000-0000-4000-8000-000000000001' }
          : { id: 'Pixel_A' }),
        phase: 'ready',
        transport: 'remote',
        viewerUrl: 'https://preview.example.test/viewer#synthetic',
      },
    };
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      protectedCodeCollabRole: () => access,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineRpcClient: async () => {
        throw new Error('ordinary RPC must stay closed');
      },
      requestEncryptedFeature: async (request) => {
        requests.push(request);
        return { ok: true, result: outcome } as never;
      },
    });
    const control =
      platform === 'ios-simulator'
        ? facade.requestIosSimulatorControl
        : facade.requestAndroidEmulatorControl;
    const args = {
      machineId: remoteMachineId,
      sessionId,
      requestedByUserId: 'owner',
      command: { action: 'status' as const },
    };
    expect(await control(args)).toMatchObject({
      success: true,
      preview: { transport: 'remote', viewerUrl: 'https://preview.example.test/viewer#synthetic' },
    });
    expect(requests).toEqual([
      {
        workspaceId,
        machineId: remoteMachineId,
        method: `${platform}/control`,
        params: { sessionId, requestedByUserId: 'owner', command: args.command },
        timeoutMs: 15000,
      },
    ]);
    expect(mintPreviewControlProof).not.toHaveBeenCalled();
    access = 'read';
    expect(await control(args)).toMatchObject({ success: false });
    expect(requests).toHaveLength(1);
    access = 'write';
    outcome = { type: `${platform}/control_response`, sessionId: 'other-session', success: true };
    expect(await control(args)).toMatchObject({ success: false });
    outcome = {
      type: `${platform}/control_response`,
      sessionId,
      success: true,
      preview: { viewerUrl: 'invalid' },
    };
    expect(await control(args)).toMatchObject({ success: false });
  }
);

describe('requestSessionLiveStatus', () => {
  it('routes over local IPC on the local plane', async () => {
    const invoke = vi.fn(async (channel: string, request: unknown) => {
      expect(channel).toBe('machineRpc.send');
      return {
        ok: true as const,
        result: {
          type: 'session/live-status_response' as const,
          machineId: localMachineId,
          sessionId,
          success: true as const,
          state: 'running' as const,
          observedAtMs: 1_700_000_000_000,
        },
        request,
      };
    });
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: { invoke },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'local',
        resolvePlaneForMachine: async () => 'local',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => {
        throw new Error('unexpected cloud RPC on local plane');
      },
    });
    const result = await facade.requestSessionLiveStatus(localMachineId, sessionId, {
      timeoutMs: 2_500,
    });
    expect(result).toEqual({
      type: 'session/live-status_response',
      machineId: localMachineId,
      sessionId,
      success: true,
      state: 'running',
      observedAtMs: 1_700_000_000_000,
    });
    expect(invoke).toHaveBeenCalledWith('machineRpc.send', {
      machineId: localMachineId,
      workspaceId,
      method: 'session/live-status',
      params: { sessionId },
      timeoutMs: 2_500,
    });
  });

  it('uses encrypted feature RPC for protected remote machines and never falls back to plaintext', async () => {
    const requests: LocalMachineRpcRequest[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => {
        throw new Error('plaintext RPC forbidden in encrypted workspaces');
      },
      requestEncryptedFeature: async (request) => {
        requests.push(request);
        return {
          ok: true,
          result: {
            type: 'session/live-status_response',
            machineId: remoteMachineId,
            sessionId,
            success: true,
            state: 'waiting',
            observedAtMs: 1_700_000_000_100,
          },
        } as never;
      },
    });
    expect(await facade.requestSessionLiveStatus(remoteMachineId, sessionId)).toMatchObject({
      success: true,
      state: 'waiting',
    });
    expect(requests).toEqual([
      {
        machineId: remoteMachineId,
        workspaceId,
        method: 'session/live-status',
        params: { sessionId },
        timeoutMs: 5_000,
      },
    ]);

    const closedFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => {
        throw new Error('plaintext RPC forbidden in encrypted workspaces');
      },
    });
    expect(await closedFacade.requestSessionLiveStatus(remoteMachineId, sessionId)).toMatchObject({
      success: false,
      state: 'unknown',
    });
  });

  it('uses cloud RPC for plaintext remote machines and converts timeout or failure to unknown', async () => {
    let reply: unknown = {
      type: 'session/live-status_response',
      machineId: remoteMachineId,
      sessionId,
      success: true,
      state: 'unknown',
      observedAtMs: 1_700_000_000_200,
      reason: 'No active session presence or pending daemon work was observed.',
    };
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () =>
        ({
          requestSessionLiveStatus: async () => {
            if (reply instanceof Error) throw reply;
            return reply;
          },
        }) as never,
    });
    expect(await facade.requestSessionLiveStatus(remoteMachineId, sessionId)).toMatchObject({
      success: true,
      state: 'unknown',
    });
    reply = null;
    expect(await facade.requestSessionLiveStatus(remoteMachineId, sessionId)).toMatchObject({
      success: false,
      state: 'unknown',
    });
    reply = new Error('transport offline');
    expect(await facade.requestSessionLiveStatus(remoteMachineId, sessionId)).toMatchObject({
      success: false,
      state: 'unknown',
      error: 'transport offline',
    });
  });

  it('rejects remote automation control in encrypted workspaces', async () => {
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: {
        getPlaneForMachine: () => 'cloud',
        resolvePlaneForMachine: async () => 'cloud',
      },
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => {
        throw new Error('must not acquire ordinary RPC client');
      },
    });
    await expect(
      facade.requestSessionAutomationControl(remoteMachineId, sessionId, 'user-1', { type: 'list' })
    ).rejects.toThrow('encrypted workspaces');
  });
});

describe('Agent configuration control', () => {
  const secret = 'SYNTHETIC_AGENT_KEY';
  const operation = {
    action: 'save' as const,
    operationId: '00000000-0000-4000-8000-000000000001',
    expectedRevision: null,
    config: {
      id: 'agent',
      machineId: remoteMachineId,
      name: 'Agent',
      cliType: 'builtin' as const,
      agentType: 'claude',
      env: { ANTHROPIC_API_KEY: secret },
    },
  };
  const outcome = { ok: true as const, id: 'agent', revision: 1 };
  const owningMachine = { machineAgentConfig: 1 } as MachineProtocolCapabilities;
  const noPlaintextClient = async () => {
    throw new Error('plaintext route');
  };

  it('seals the operation to the remote machine and pins both requests to one device', async () => {
    const machineKey = await createRpcSecretRecipient();
    const frames: string[] = [];
    const devices: Array<string | undefined> = [];
    let received: unknown;
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => owningMachine,
      getMachineRpcClient: noPlaintextClient,
      requestEncryptedFeature: async (request, options) => {
        frames.push(JSON.stringify(request));
        devices.push(options?.expectedDevice);
        options?.onPrepared?.('device-1');
        const type = 'machine/agent-config' as const;
        const params = AgentConfigExchangeParamsSchema.parse(request.params);
        const { exchangeId } = params;
        if (params.action === 'prepare')
          return {
            ok: true,
            result: {
              type,
              action: 'prepare',
              exchangeId,
              operationKey: RpcSecretPublicKeyV2Schema.parse(machineKey.publicKey),
            },
          };
        const scope = {
          workspaceId,
          machineId: remoteMachineId,
          requesterDevice: 'device-1',
          exchangeId,
        };
        received = JSON.parse(
          await machineKey.decrypt(
            params.operationEnvelope,
            agentConfigExchangeContext('operation', scope),
            AgentConfigSecretEnvelopeSchema
          )
        );
        return {
          ok: true,
          result: {
            type,
            action: 'execute',
            exchangeId,
            outcomeEnvelope: AgentConfigSecretEnvelopeSchema.parse(
              await encryptRpcSecret(
                params.responseKey,
                JSON.stringify(outcome),
                agentConfigExchangeContext('outcome', scope),
                AgentConfigSecretEnvelopeSchema
              )
            ),
          },
        };
      },
    });

    expect(await facade.requestMachineAgentConfig(remoteMachineId, operation)).toEqual(outcome);
    expect(received).toEqual(operation);
    expect(devices).toEqual([undefined, 'device-1']);
    expect(frames.join()).not.toContain(secret);
  });

  it('uses the machine client of an ordinary workspace, which seals the operation itself', async () => {
    const received: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => owningMachine,
      getMachineRpcClient: async (machineId) =>
        ({
          requestMachineAgentConfig: async (sent: unknown) => {
            received.push([machineId, sent]);
            return outcome;
          },
        }) as never,
    });
    expect(await facade.requestMachineAgentConfig(remoteMachineId, operation)).toEqual(outcome);
    expect(received).toEqual([[remoteMachineId, operation]]);
  });

  it('hands the operation to this computer without the network', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (_channel: string, request: LocalMachineRpcRequest) => {
          sent.push(request.params);
          return {
            ok: true,
            result: { type: 'machine/agent-config', action: 'operation', outcome },
          };
        },
      },
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      isLocalControlMachine: (id) => id === localMachineId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => owningMachine,
      getMachineRpcClient: noPlaintextClient,
      requestEncryptedFeature: async () => {
        throw new Error('network route');
      },
    });
    expect(await facade.requestMachineAgentConfig(localMachineId, operation)).toEqual(outcome);
    expect(sent).toEqual([operation]);
  });

  it.each([
    ['an older machine', {} as MachineProtocolCapabilities, true],
    ['a host without the encrypted channel', owningMachine, false],
  ])('sends nothing for %s', async (_name, capabilities, encrypted) => {
    const sent: unknown[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => capabilities,
      getMachineRpcClient: async () => {
        sent.push('plaintext');
        throw new Error('plaintext route');
      },
      ...(encrypted
        ? {
            requestEncryptedFeature: async (request: LocalMachineRpcRequest) => {
              sent.push(request);
              return { ok: false as const, error: 'unexpected' };
            },
          }
        : {}),
    });
    expect(await facade.requestMachineAgentConfig(remoteMachineId, operation)).toMatchObject({
      ok: false,
      code: 'unavailable',
    });
    expect(sent).toEqual([]);
  });

  it('authenticates reads and private save blocks on one device identity and drops late replies after withdrawal', async () => {
    const lifetime = new AbortController();
    const session = createStore<PlatformSessionState>({
      status: 'authenticated',
      user: { id: 'reader' },
    });
    const context = {
      hostInstance: 'f'.repeat(32),
      capabilityGeneration: 3,
      capabilities: { codeCollabV3StreamsFiles: 1, codeCollabV3StreamsSave: 1 },
    };
    const view = {
      machineId: remoteMachineId,
      canManage: true,
      readSharedSessionIds: [sessionId],
      codeCollabV3StreamsContext: context,
    };
    let rows: import('@lody/platform').SessionAccessView[] = [{ ...view, canManage: false }];
    const port: SessionAccessPort = {
      list: async () => rows,
      read: async () => view,
      subscribe: () => () => {},
      set: async () => {
        throw Error('read only');
      },
    };
    const shared = acquireSessionAccessStore(port, 'reader', workspaceId);
    await shared.store.refresh();
    const issued: { callerDeviceId: string; popPublicKey: string }[] = [];
    const replyRoot = randomBytes(32);
    const login = 'secret-login-token';
    vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
      expect(url.href).toBe('https://test.invalid/api/rpc/identity');
      expect(options).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + login },
      });
      const body = JSON.parse(String(options.body));
      expect(body).toEqual({
        workspaceId,
        callerDeviceId: expect.any(String),
        popPublicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      });
      issued.push(body);
      return Response.json({
        replyRootKey: replyRoot.toString('base64url'),
        grantToken: 'identity-' + issued.length,
        callerDeviceId: body.callerDeviceId,
        authGeneration: 'generation-' + issued.length,
        expiresAt: now + 900000,
      });
    });
    let now = 1000000;
    const sent: unknown[] = [];
    const page = {
      status: 'ok',
      revision: 'rev',
      entries: [{ name: 'index.ts', kind: 'file' }],
      nextCursor: null,
      coverage: 'complete',
      consistency: 'live',
    };
    let receive!: (batch: LoroJsonStreamBatch) => void | Promise<void>;
    let withdraw = false;
    const decryptedSaves: unknown[] = [];
    const append = async (_: string, value: unknown) => {
      const request = JSON.parse(typeof value === 'string' ? value : JSON.stringify(value));
      const inner = (await decryptCodeCollabV2RpcPayload(request.params, 'owner')) as {
        v3Proof: CodeCollabV3StreamsRequestProof;
        params: { sessionId: string; nonce: string; ciphertext: string };
      };
      sent.push(inner);
      const iv = randomBytes(12);
      const key = createHmac('sha256', replyRoot)
        .update('lody.rpc.machine.v1\0' + request.machineId)
        .digest();
      if (request.method === 'code-collab/v3-save') {
        expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(262144);
        expect(Object.keys(inner.params).sort()).toEqual(['ciphertext', 'nonce', 'sessionId']);
        expect(inner.v3Proof.kind).toBe('machine-write-pop-v1');
        expect(inner.v3Proof.intentDigest).toBe(
          await computeCodeCollabV3IntentDigest(inner.params)
        );
        const pub = await crypto.subtle.importKey(
          'raw',
          Buffer.from(issued.at(-1)!.popPublicKey, 'base64url'),
          'Ed25519',
          false,
          ['verify']
        );
        const input = buildCodeCollabV3PopSigningInput({
          ...inner.v3Proof,
          workspaceId,
          machineId: remoteMachineId,
          sessionId,
          ownerSessionId: 'owner',
          method: request.method,
        });
        expect(
          await crypto.subtle.verify(
            'Ed25519',
            pub,
            Buffer.from(inner.v3Proof.popSignature, 'base64url'),
            new Uint8Array(input)
          )
        ).toBe(true);
        const saveKey = createHmac('sha256', key)
          .update('lody.rpc.machine.save.v1\0' + request.id)
          .digest();
        const decipher = createDecipheriv(
          'aes-256-gcm',
          saveKey,
          Buffer.from(inner.params.nonce, 'base64url')
        );
        decipher.setAAD(Buffer.from(request.method));
        const sealed = Buffer.from(inner.params.ciphertext, 'base64url');
        decipher.setAuthTag(sealed.subarray(-16));
        decryptedSaves.push(
          JSON.parse(
            Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString()
          )
        );
      }
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from('lody.rpc.reply.v1\0' + inner.v3Proof.popSignature));
      const ciphertext = Buffer.concat([
        cipher.update(
          JSON.stringify(
            request.method === 'code-collab/v3-save'
              ? { status: 'ok', index: 1, accepted: true }
              : page
          )
        ),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      if (withdraw) {
        rows = [];
        await shared.store.refresh();
      }
      const reply = {
        jsonrpc: '2.0',
        id: request.id,
        method: request.method,
        rpcVersion: '1',
        machineId: remoteMachineId,
        result: {
          ...(await encryptCodeCollabV2RpcPayload('owner', null)),
          iv: iv.toString('base64url'),
          ciphertext: ciphertext.toString('base64url'),
        },
      };
      await receive({
        messages: [reply],
        messageByteLengths: [Buffer.byteLength(JSON.stringify(reply))],
        upToDate: true,
      });
      return '1';
    };
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId: remoteMachineId,
      now: () => now,
      streamClient: {
        ensureJsonStream: async () => {},
        appendJson: append,
        appendRawJson: append,
        readJsonLive: async (_id, _state, onBatch, options) => {
          receive = onBatch;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener('abort', () => resolve(), { once: true })
          );
        },
      },
    });
    const streams = createStreamsCodeCollabV3ReadAdapter({
      workspaceId,
      accountId: 'reader',
      session,
      port,
      signal: lifetime.signal,
      now: () => now,
      tokenEndpoint: 'https://test.invalid/api/loro-streams/token',
      getClient: async () => client,
    });
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: false,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => client,
      codeCollabV3Remote: { streams: streams.adapter },
    });
    const readContext = () =>
      facade.requestCodeCollabV3Context('streams', remoteMachineId, { sessionId });
    const query = () =>
      facade.requestCodeCollabV3Query(
        'streams',
        remoteMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance: context.hostInstance,
          capabilityGeneration: 3,
          kind: 'dir',
          path: 'src',
        },
        { ownerSessionId: 'owner' }
      );
    try {
      expect(await readContext()).toBeNull();
      streams.setToken(login);
      expect(
        await facade.requestCodeCollabV3Context('streams', localMachineId, { sessionId })
      ).toBeNull();
      // A shared Session on somebody else's machine stays on its old path.
      expect(await readContext()).toBeNull();
      expect(await query()).toEqual({ status: 'error', code: 'permission_denied' });
      rows = [{ ...view, codeCollabV3StreamsContext: undefined }];
      await shared.store.refresh();
      expect(await readContext()).toBeNull();
      expect(sent).toHaveLength(0);
      // Explicit null from a backend or proxy is normalized like an omitted field
      // so older Hosts still fall back cleanly, while malformed values map to null
      // and block fallback.
      const decodedNull = cloudOperations.machines.listSessionAccess.decode!([
        { ...view, codeCollabV3StreamsContext: null },
      ]);
      if (!decodedNull.ok) throw Error('Lost access row for explicit null');
      expect(decodedNull.data[0]?.codeCollabV3StreamsContext).toBeUndefined();
      rows = decodedNull.data;
      await shared.store.refresh();
      expect(await readContext()).toBeNull();
      expect(sent).toHaveLength(0);
      const decoded = cloudOperations.machines.listSessionAccess.decode!([
        { ...view, codeCollabV3StreamsContext: { ...context, hostInstance: '' } },
      ]);
      if (!decoded.ok) throw Error('Lost access row');
      expect(decoded.data[0]?.codeCollabV3StreamsContext).toBeNull();
      rows = decoded.data;
      await shared.store.refresh();
      expect(await readContext()).toEqual({ status: 'error', code: 'unavailable' });
      expect(await query()).toEqual({ status: 'error', code: 'permission_denied' });
      rows = [view];
      await shared.store.refresh();
      expect(await readContext()).toEqual({
        ...context,
        status: 'ok',
        capabilities: {
          codeCollabV3StreamsFiles: 1,
          codeCollabV3StreamsBrowse: 1,
          codeCollabV3StreamsSave: 1,
        },
      });
      expect(issued).toHaveLength(0);
      expect(await query()).toEqual(page);
      now += 120000;
      expect(await query()).toEqual(page);
      expect(issued).toHaveLength(1);
      expect(JSON.stringify(sent)).not.toContain(login);
      expect(JSON.stringify(sent)).not.toContain(replyRoot.toString('base64url'));
      expect(sent[0]).toMatchObject({
        params: { sessionId },
        v3Proof: {
          kind: 'session-read-pop-v1',
          callerDeviceId: issued[0]!.callerDeviceId,
          grantToken: 'identity-1',
        },
      });
      const draft = randomBytes(65536);
      const put = {
        op: 'put' as const,
        sessionId,
        rootId: 'main' as const,
        hostInstance: context.hostInstance,
        capabilityGeneration: 3,
        saveId: 'a'.repeat(32),
        uploadId: 'private-upload',
        index: 1,
        data: draft.toString('base64'),
        blockDigest: ('sha256:' +
          createHash('sha256').update(draft).digest('hex')) as `sha256:${string}`,
      };
      const save = () =>
        facade.requestCodeCollabV3Save('streams', remoteMachineId, put, {
          ownerSessionId: 'owner',
        });
      expect(await save()).toEqual({ status: 'ok', index: 1, accepted: true });
      expect(issued).toHaveLength(1);
      expect(decryptedSaves).toEqual([put]);
      expect(JSON.stringify(sent)).not.toContain('private-upload');
      const first = streams.access.getEpoch(remoteMachineId);
      now += 775000;
      // Renewal invalidates the upload. Never send an old block using a new identity.
      expect(await save()).toEqual({ status: 'error', code: 'permission_denied' });
      expect(decryptedSaves).toEqual([put]);
      expect(await query()).toEqual(page);
      expect(issued).toHaveLength(2);
      expect(issued[0]).toEqual(issued[1]);
      expect(sent[3]).toMatchObject({
        v3Proof: { grantToken: 'identity-2', authGeneration: 'generation-2' },
      });
      const before = streams.access.getEpoch(remoteMachineId);
      expect(before).not.toBe(first);
      withdraw = true;
      expect(await query()).toMatchObject({ status: 'error', code: 'permission_denied' });
      expect(streams.access.getEpoch(remoteMachineId)).not.toBe(before);
      expect(await query()).toMatchObject({ status: 'error', code: 'permission_denied' });
      expect(await save()).toEqual({ status: 'error', code: 'permission_denied' });
      expect(sent).toHaveLength(5);
      expect(await readContext()).toEqual({ status: 'error', code: 'permission_denied' });
      rows = [view];
      withdraw = false;
      await shared.store.refresh();
      session.set({ status: 'unauthenticated' });
      expect(await query()).toMatchObject({ status: 'error', code: 'permission_denied' });
      session.set({ status: 'authenticated', user: { id: 'reader' } });
      streams.setToken(login);
      expect(await readContext()).toMatchObject({ status: 'ok' });
      expect(await query()).toEqual(page);
      expect(issued[2]!.callerDeviceId).not.toBe(issued[0]!.callerDeviceId);
      const revokedNull = cloudOperations.machines.listSessionAccess.decode!([
        { ...view, codeCollabV3StreamsContext: null },
      ]);
      if (!revokedNull.ok) throw Error('Lost access row for revoked null');
      rows = revokedNull.data;
      await shared.store.refresh();
      expect(await readContext()).toEqual({ status: 'error', code: 'permission_denied' });
      expect(await query()).toEqual({ status: 'error', code: 'permission_denied' });
      rows = [view];
      await shared.store.refresh();
      expect(await readContext()).toMatchObject({ status: 'ok' });
      rows = [{ ...view, canManage: false }];
      await shared.store.refresh();
      expect(await readContext()).toEqual({ status: 'error', code: 'permission_denied' });
      expect(await query()).toEqual({ status: 'error', code: 'permission_denied' });
      lifetime.abort();
      expect(await query()).toMatchObject({ status: 'error', code: 'permission_denied' });
    } finally {
      lifetime.abort();
      client.stop();
      shared.release();
    }
  });

  it('routes Code Collab v3 local methods only to trusted local machines with strict byte limits', async () => {
    const hostInstance = '0123456789abcdef0123456789abcdef';
    const sent: LocalMachineRpcRequest[] = [];
    let nextReply: unknown = {
      ok: true,
      result: {
        status: 'ok',
        hostInstance,
        capabilityGeneration: 1,
        capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
      },
    };
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (channel: string, request: LocalMachineRpcRequest) => {
          expect(channel).toBe('machineRpc.send');
          sent.push(request);
          return nextReply;
        },
      },
    });

    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: (id) => (id === localMachineId ? 'local' : 'cloud'),
        resolvePlaneForMachine: async (id) => (id === localMachineId ? 'local' : 'cloud'),
      },
      getMachineRpcClient: async () => {
        throw new Error('Remote Streams RPC must never be called for v3');
      },
      requestEncryptedFeature: async () => {
        throw new Error('E2EE remote RPC must never be called for v3');
      },
    });

    // Cloud target returns null without calling IPC or cloud.
    expect(
      await facade.requestLocalCodeCollabV3Context(
        remoteMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();
    expect(sent).toHaveLength(0);

    // Local target succeeds and carries ownerSessionId only on outer envelope.
    const ctx = await facade.requestLocalCodeCollabV3Context(
      localMachineId,
      { sessionId },
      { ownerSessionId: 'owner-1' }
    );
    expect(ctx).toEqual({
      status: 'ok',
      hostInstance,
      capabilityGeneration: 1,
      capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
    });
    expect(sent[0]).toMatchObject({
      machineId: localMachineId,
      workspaceId,
      ownerSessionId: 'owner-1',
      method: 'code-collab/v3-context',
      params: { sessionId },
    });

    // v3-query dir and v3-diff succeed on local target.
    nextReply = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'index.ts', kind: 'file' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
    };
    const queryRes = await facade.requestLocalCodeCollabV3Query(
      localMachineId,
      {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        kind: 'dir',
        path: 'src',
      },
      { ownerSessionId: 'owner-1' }
    );
    expect(queryRes).toMatchObject({ status: 'ok', entries: [{ name: 'index.ts', kind: 'file' }] });

    nextReply = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'diff-rev-1',
        comparisonId: 'cmp-1',
        base: 'main',
        entries: [{ path: 'src/index.ts', status: 'ok', add: 3, del: 1 }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'snapshot',
      },
    };
    const diffRes = await facade.requestLocalCodeCollabV3Diff(
      localMachineId,
      {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        source: { kind: 'current', scope: 'branch' },
      },
      { ownerSessionId: 'owner-1' }
    );
    expect(diffRes).toMatchObject({ status: 'ok', comparisonId: 'cmp-1' });

    nextReply = { ok: false, error: 'method_unavailable' };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();

    nextReply = { ok: false, code: 'method_unavailable', error: 'invalid_request' };
    expect(
      await facade.requestLocalCodeCollabV3Query(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          kind: 'dir',
          path: 'src',
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();

    nextReply = {
      ok: false,
      code: 'invalid_input',
      error: "unsupported machine-rpc method 'code-collab/v3-context'",
    };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();

    nextReply = { ok: false, code: 'unsupported_before_dispatch', error: 'old_host' };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();

    nextReply = { ok: false, code: 'method_unavailable', error: 'x'.repeat(262144) };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });

    nextReply = { ok: false, code: 'permission_denied', error: 'method_unavailable' };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'permission_denied' });

    nextReply = { ok: false, error: 'request_timeout' };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable', retryable: true });

    nextReply = { ok: false, error: 'invalid_response:http_400' };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });

    const futureHost = {
      ok: true,
      result: {
        status: 'ok',
        hostInstance,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3LocalBrowse: 2,
          codeCollabV3LocalDiffList: 1,
          codeCollabV3LocalFiles: 1,
        },
      },
    };
    nextReply = futureHost;
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual(futureHost.result);

    nextReply = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev-diff-live',
        comparisonId: 'cmp-live',
        entries: [{ path: 'src/index.ts', status: 'ok' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
    };
    expect(
      await facade.requestLocalCodeCollabV3Diff(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          source: { kind: 'current', scope: 'branch' },
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });

    nextReply = {
      ok: true,
      result: { status: 'unchanged', revision: 'rev-1' },
    };
    expect(
      await facade.requestLocalCodeCollabV3Query(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          kind: 'dir',
          path: 'src',
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });
    expect(
      await facade.requestLocalCodeCollabV3Diff(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          source: { kind: 'current', scope: 'branch' },
          ifRevision: 'rev-expected',
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });
    expect(
      await facade.requestLocalCodeCollabV3Diff(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          source: { kind: 'current', scope: 'branch' },
          ifRevision: 'rev-1',
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'unchanged', revision: 'rev-1' });

    nextReply = { ok: true, result: { invalid: true } };
    expect(
      await facade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });

    // Oversized request (> 262,144 UTF-8 bytes) is rejected locally without invoking IPC.
    const countBeforeOversize = sent.length;
    const hugePaths = Array.from({ length: 128 }, (_, i) => `p${i}-${'中'.repeat(700)}`);
    const oversizedReqRes = await facade.requestLocalCodeCollabV3Query(
      localMachineId,
      {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        kind: 'check',
        paths: hugePaths,
      },
      { ownerSessionId: 'owner-1' }
    );
    expect(oversizedReqRes).toEqual({ status: 'error', code: 'invalid_request' });
    expect(sent).toHaveLength(countBeforeOversize);

    nextReply = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev-huge',
        entries: Array.from({ length: 128 }, (_, i) => ({
          name: `f${i}-${'a'.repeat(2100)}`,
          kind: 'file',
        })),
        nextCursor: null,
        coverage: 'partial',
        consistency: 'live',
      },
    };
    expect(
      await facade.requestLocalCodeCollabV3Query(
        localMachineId,
        {
          sessionId,
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
        },
        { ownerSessionId: 'owner-1' }
      )
    ).toEqual({ status: 'error', code: 'unavailable' });

    // Unresolved machine route (null plane) returns null without calling IPC or cloud.
    const pendingFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => undefined,
      targetRouter: {
        getPlaneForMachine: () => null,
        resolvePlaneForMachine: async () => {
          throw new Error('workspace_target_pending');
        },
      },
      getMachineRpcClient: async () => {
        throw new Error('cloud fallback forbidden');
      },
    });
    const sentBeforePending = sent.length;
    expect(
      await pendingFacade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();
    expect(sent).toHaveLength(sentBeforePending);

    // Encrypted same-machine control checks isLocalControlMachine and never falls back to E2EE.
    const e2eeLocalFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      isLocalControlMachine: (id) => id === localMachineId,
      targetRouter: cloudTargetRouter,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      getMachineRpcClient: async () => {
        throw new Error('cloud fallback forbidden');
      },
      requestEncryptedFeature: async () => {
        throw new Error('E2EE fallback forbidden');
      },
    });
    nextReply = {
      ok: true,
      result: {
        status: 'ok',
        hostInstance,
        capabilityGeneration: 1,
        capabilities: { codeCollabV3LocalBrowse: 1 },
      },
    };
    expect(
      await e2eeLocalFacade.requestLocalCodeCollabV3Context(
        remoteMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();
    expect(
      await e2eeLocalFacade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toMatchObject({ status: 'ok', hostInstance });

    // Non-Electron environment returns null without throwing.
    vi.stubGlobal('window', undefined);
    expect(
      await e2eeLocalFacade.requestLocalCodeCollabV3Context(
        localMachineId,
        { sessionId },
        { ownerSessionId: 'owner-1' }
      )
    ).toBeNull();
  });

  it('supports Local v3 read/diff-read/save and plane-scoped remote injection without relaxing unverified planes', async () => {
    const hostInstance = '0123456789abcdef0123456789abcdef';
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    const saveId = 'fedcba9876543210fedcba9876543210';
    const dataB64 = Buffer.from('hello').toString('base64');
    const localSent: LocalMachineRpcRequest[] = [];
    vi.stubGlobal('window', {
      __LODY_ELECTRON__: true,
      ipc: {
        invoke: async (channel: string, request: LocalMachineRpcRequest) => {
          expect(channel).toBe('machineRpc.send');
          localSent.push(request);
          if (request.method === 'code-collab/v3-read') {
            return {
              ok: true,
              result: {
                status: 'ok',
                blocks: [
                  {
                    version: 'v1',
                    offset: 0,
                    rawLength: 5,
                    totalBytes: 5,
                    encoding: 'raw',
                    encodedLength: 5,
                    blockDigest: digestA,
                    data: dataB64,
                  },
                ],
                nextOffset: null,
              },
            };
          }
          if (request.method === 'code-collab/v3-diff-read') {
            return {
              ok: true,
              result: {
                status: 'ok',
                results: [
                  {
                    index: 0,
                    blocks: [
                      {
                        version: 'v1',
                        offset: 0,
                        rawLength: 5,
                        totalBytes: 5,
                        encoding: 'raw',
                        encodedLength: 5,
                        blockDigest: digestA,
                        data: dataB64,
                      },
                    ],
                    nextOffset: null,
                  },
                ],
                nextIndex: null,
              },
            };
          }
          if (request.method === 'code-collab/v3-save') {
            return {
              ok: true,
              result: {
                status: 'ok',
                version: 'v2',
                digest: digestB,
                rawBytes: 5,
              },
            };
          }
          return { ok: false, error: 'unexpected_method' };
        },
      },
    });

    const remoteCalls: string[] = [];
    const facade = createWorkspaceMachineRpcFacade({
      workspaceId,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: {
        getPlaneForMachine: (id) => (id === localMachineId ? 'local' : 'cloud'),
        resolvePlaneForMachine: async (id) => (id === localMachineId ? 'local' : 'cloud'),
      },
      getMachineRpcClient: async () => {
        throw new Error('legacy cloud fallback forbidden');
      },
      codeCollabV3Remote: {
        streams: {
          getVerifiedContext: async ({ plane }) => {
            remoteCalls.push(`ctx:${plane}`);
            return {
              status: 'ok',
              hostInstance,
              capabilityGeneration: 1,
              capabilities: { codeCollabV3StreamsFiles: 1 },
            };
          },
          sendRequest: async ({ plane, method }) => {
            remoteCalls.push(`${plane}:${method}`);
            return {
              status: 'ok',
              blocks: [
                {
                  version: 'v1',
                  offset: 0,
                  rawLength: 5,
                  totalBytes: 5,
                  encoding: 'raw',
                  encodedLength: 5,
                  blockDigest: digestA,
                  data: dataB64,
                },
              ],
              nextOffset: null,
            };
          },
        },
      },
    });

    // Local read, diff-read, save
    expect(
      await facade.requestLocalCodeCollabV3Read(localMachineId, {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        handle: 'h-1',
        offset: 0,
        length: 5,
      })
    ).toMatchObject({ status: 'ok', nextOffset: null });
    expect(
      await facade.requestLocalCodeCollabV3DiffRead(localMachineId, {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        comparisonId: 'cmp-1',
        reads: [{ handle: 'h-1', offset: 0, length: 5 }],
      })
    ).toMatchObject({ status: 'ok', nextIndex: null });
    expect(
      await facade.requestLocalCodeCollabV3Save(localMachineId, {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        op: 'single',
        saveId,
        path: 'a.txt',
        baseVersion: 'v1',
        baseDigest: digestA,
        newDigest: digestB,
        rawBytes: 5,
        format: { encoding: 'utf8', eol: 'lf', bom: false },
        data: dataB64,
      })
    ).toMatchObject({ status: 'ok', version: 'v2', digest: digestB, rawBytes: 5 });
    expect(localSent.map((r) => r.method)).toEqual([
      'code-collab/v3-read',
      'code-collab/v3-diff-read',
      'code-collab/v3-save',
    ]);

    // Injected Streams plane works; uninjected E2EE plane returns null (no relaxation).
    expect(
      await facade.requestCodeCollabV3Context('streams', remoteMachineId, { sessionId })
    ).toMatchObject({ status: 'ok', capabilities: { codeCollabV3StreamsFiles: 1 } });
    expect(
      await facade.requestCodeCollabV3Read('streams', remoteMachineId, {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        handle: 'h-1',
        offset: 0,
        length: 5,
      })
    ).toMatchObject({ status: 'ok', nextOffset: null });
    expect(
      await facade.requestCodeCollabV3Context('e2ee', remoteMachineId, { sessionId })
    ).toBeNull();
    expect(remoteCalls).toEqual(['ctx:streams', 'streams:code-collab/v3-read']);

    // Protected workspace strictly refuses ordinary Streams plane (no E2EE -> Streams downgrade).
    const protectedFacade = createWorkspaceMachineRpcFacade({
      workspaceId,
      protectedContent: true,
      getMachineProtocolCapabilities: async () => CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      targetRouter: cloudTargetRouter,
      getMachineRpcClient: async () => {
        throw new Error('plaintext forbidden');
      },
      codeCollabV3Remote: {
        streams: {
          getVerifiedContext: async () => {
            throw new Error('must not call streams on protected workspace');
          },
          sendRequest: async () => {
            throw new Error('must not call streams on protected workspace');
          },
        },
      },
    });
    expect(
      await protectedFacade.requestCodeCollabV3Context('streams', remoteMachineId, { sessionId })
    ).toEqual({ status: 'error', code: 'permission_denied' });
    expect(
      await protectedFacade.requestCodeCollabV3Read('streams', remoteMachineId, {
        sessionId,
        rootId: 'main',
        hostInstance,
        capabilityGeneration: 1,
        handle: 'h-1',
        offset: 0,
        length: 5,
      })
    ).toEqual({ status: 'error', code: 'permission_denied' });
  });
});

describe('app-server plaintext RPC client gateway error recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createBridge(handlers?: {
    onAppend?: (payload: unknown) => Promise<unknown>;
    onEnsure?: (payload: unknown) => Promise<unknown>;
  }) {
    const ensures: Array<{ streamId: string }> = [];
    const observes: Array<{ observationId: string; streamId: string; offset: string }> = [];
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const bridge = {
      nativeWorkspaceMeta: true,
      appServerStreams: true,
      invoke: vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === 'nativeWorkspaceMeta.ensurePlaintextRpcStream') {
          ensures.push(payload as { streamId: string });
          if (handlers?.onEnsure) return await handlers.onEnsure(payload);
          return null;
        }
        if (channel === 'nativeWorkspaceMeta.appendPlaintextRpcRequest') {
          if (handlers?.onAppend) return await handlers.onAppend(payload);
          return null;
        }
        if (channel === 'nativeWorkspaceMeta.observePlaintextRpcResponse') {
          observes.push(payload as { observationId: string; streamId: string; offset: string });
          return null;
        }
        return null;
      }),
      on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(listener);
        listeners.set(channel, set);
        return () => set.delete(listener);
      }),
      send: vi.fn(),
    };
    const emit = (channel: string, payload: unknown) => {
      for (const listener of listeners.get(channel) ?? []) listener(payload);
    };
    return { bridge, ensures, observes, emit };
  }

  it('recovers from 404 by ensuring the response stream and reopening from -1', async () => {
    const workspaceId = 'ws-plain-404' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    let lastRequestId: string | undefined;
    const { bridge, ensures, observes, emit } = createBridge({
      onAppend: async (raw) => {
        lastRequestId = (raw as { payload?: { id?: string } }).payload?.id;
        return null;
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: createAppServerPlaintextRpcClient(bridge, workspaceId),
    });
    try {
      const firstCall = client.requestMachinePing({ requestId: 'ping-404', timeoutMs: 5_000 });
      await vi.waitFor(() => expect(observes).toHaveLength(1));
      const obs1 = observes[0]!;
      expect(obs1.offset).toBe('-1');
      const ensuresBefore = ensures.length;

      // Advance offset to '5' with an unrelated batch, then fail the live read with 404.
      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs1.observationId,
        event: { kind: 'batch', messages: [], nextOffset: '5' },
      });
      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs1.observationId,
        event: { kind: 'error', status: 404, message: 'rpc_stream_http_404' },
      });

      await vi.waitFor(() => expect(observes).toHaveLength(2));
      expect(ensures.slice(ensuresBefore).some((e) => e.streamId === obs1.streamId)).toBe(true);
      const obs2 = observes[1]!;
      expect(obs2.offset).toBe('-1');
      await vi.waitFor(() => expect(lastRequestId).toBeTruthy());

      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs2.observationId,
        event: {
          kind: 'batch',
          nextOffset: '6',
          messages: [
            {
              jsonrpc: '2.0',
              id: lastRequestId,
              method: 'machine/ping',
              rpcVersion: '1',
              machineId,
              result: {
                type: 'machine/ping_response',
                machineId,
                requestId: 'ping-404',
                success: true,
                message: 'pong',
              },
            },
          ],
        },
      });
      expect(await firstCall).toEqual({
        type: 'machine/ping_response',
        machineId,
        requestId: 'ping-404',
        success: true,
        message: 'pong',
      });
    } finally {
      client.stop();
    }
  });

  it('recovers from 410 by reopening from -1 without re-ensuring the response stream', async () => {
    const workspaceId = 'ws-plain-410' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    let lastRequestId: string | undefined;
    const { bridge, ensures, observes, emit } = createBridge({
      onAppend: async (raw) => {
        lastRequestId = (raw as { payload?: { id?: string } }).payload?.id;
        return null;
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: createAppServerPlaintextRpcClient(bridge, workspaceId),
    });
    try {
      const firstCall = client.requestMachinePing({ requestId: 'ping-410', timeoutMs: 5_000 });
      await vi.waitFor(() => expect(observes).toHaveLength(1));
      const obs1 = observes[0]!;
      const ensuresBefore = ensures.length;

      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs1.observationId,
        event: { kind: 'batch', messages: [], nextOffset: '5' },
      });
      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs1.observationId,
        event: { kind: 'error', status: 410, message: 'rpc_stream_http_410' },
      });

      await vi.waitFor(() => expect(observes).toHaveLength(2));
      expect(ensures).toHaveLength(ensuresBefore);
      const obs2 = observes[1]!;
      expect(obs2.offset).toBe('-1');
      await vi.waitFor(() => expect(lastRequestId).toBeTruthy());

      emit('nativeWorkspaceMeta.rpc', {
        observationId: obs2.observationId,
        event: {
          kind: 'batch',
          nextOffset: '6',
          messages: [
            {
              jsonrpc: '2.0',
              id: lastRequestId,
              method: 'machine/ping',
              rpcVersion: '1',
              machineId,
              result: {
                type: 'machine/ping_response',
                machineId,
                requestId: 'ping-410',
                success: true,
                message: 'pong',
              },
            },
          ],
        },
      });
      expect(await firstCall).toEqual({
        type: 'machine/ping_response',
        machineId,
        requestId: 'ping-410',
        success: true,
        message: 'pong',
      });
    } finally {
      client.stop();
    }
  });

  it('classifies append 404 errors as machine_rpc_unavailable', async () => {
    const workspaceId = 'ws-plain-append-404' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const { bridge } = createBridge({
      onAppend: async () => {
        throw new Error(
          "Error invoking remote method 'nativeWorkspaceMeta.appendPlaintextRpcRequest': Error: rpc_stream_http_404"
        );
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient: createAppServerPlaintextRpcClient(bridge, workspaceId),
    });
    try {
      const outcome = await client.callRaw({
        method: 'machine/ping',
        params: { requestId: 'ping-append-404' },
        timeoutMs: 5_000,
      });
      expect(outcome).toMatchObject({ ok: false, code: 'machine_rpc_unavailable' });
    } finally {
      client.stop();
    }
  });
});
