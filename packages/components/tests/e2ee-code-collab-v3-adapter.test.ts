import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { MachineId, SessionId, WorkspaceId } from '@lody/shared';
import {
  encodeCodeCollabV3Base64,
  type CodeCollabV3Sha256Digest,
} from '@lody/shared/code-collab-v3';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import {
  createE2eeCodeCollabV3ReadAdapter,
  type VerifiedE2eeMemberRole,
} from '../src/providers/e2ee-code-collab-v3-adapter';
import { createWorkspaceMachineRpcFacade } from '../src/providers/workspace-machine-rpc-facade';

const WORKSPACE_ID = 'ws-e2ee-v3' as WorkspaceId;
const MACHINE_ID = 'machine-e2ee-1' as MachineId;
const SESSION_ID = 'session-e2ee-1' as SessionId;
const HOST_A = 'a'.repeat(32);
const HOST_B = 'b'.repeat(32);

function sha256(bytes: Uint8Array): CodeCollabV3Sha256Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

describe('createE2eeCodeCollabV3ReadAdapter (signed E2EE read client)', () => {
  it('enables Browse, Files, DiffList, and Diff for owner with Save on the encrypted plane', async () => {
    const sampleBytes = new TextEncoder().encode('hello e2ee\n');
    const sampleDigest = sha256(sampleBytes);
    const sampleBlock = {
      version: 'v1',
      offset: 0,
      rawLength: sampleBytes.byteLength,
      totalBytes: sampleBytes.byteLength,
      encoding: 'raw' as const,
      encodedLength: sampleBytes.byteLength,
      blockDigest: sampleDigest,
      data: encodeCodeCollabV3Base64(sampleBytes),
    };

    let writable = true;
    const sentRequests: LocalMachineRpcRequest[] = [];
    const adapter = createE2eeCodeCollabV3ReadAdapter({
      canWrite: () => writable,
      workspaceId: WORKSPACE_ID,
      getMemberRole: () => 'owner',
      readMachineMeta: async () => ({
        protocolCapabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeFiles: 1,
          codeCollabV3E2eeDiffList: 1,
          codeCollabV3E2eeDiff: 1,
          codeCollabV3E2eeSave: 1,
        },
        codeCollabV3E2eeContext: {
          hostInstance: HOST_A,
          capabilityGeneration: 3,
          capabilities: {
            codeCollabV3E2eeBrowse: 1,
            codeCollabV3E2eeFiles: 1,
            codeCollabV3E2eeDiffList: 1,
            codeCollabV3E2eeDiff: 1,
            codeCollabV3E2eeSave: 1,
          },
        },
      }),
      requestEncryptedFeature: async (req): Promise<LocalMachineRpcResponse> => {
        sentRequests.push(req);
        if (req.method === 'code-collab/v3-save')
          return { ok: true, result: { status: 'unknown' } };
        if (req.method === 'code-collab/v3-query') {
          const p = req.params as { kind?: string };
          if (p.kind === 'file') {
            return {
              ok: true,
              result: {
                status: 'ok',
                file: {
                  handle: 'h-file-1',
                  version: 'v1',
                  rawBytes: sampleBytes.byteLength,
                  kind: 'text',
                  format: { encoding: 'utf8', eol: 'lf', bom: false },
                  digest: sampleDigest,
                  blockBytes: 65536,
                },
                inlineBlocks: [sampleBlock],
                nextOffset: null,
              },
            };
          }
          return {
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
        }
        if (req.method === 'code-collab/v3-read') {
          return {
            ok: true,
            result: {
              status: 'ok',
              blocks: [sampleBlock],
              nextOffset: null,
            },
          };
        }
        if (req.method === 'code-collab/v3-diff') {
          const p = req.params as { path?: string };
          if (p.path) {
            return {
              ok: true,
              result: {
                status: 'ok',
                comparisonId: 'cmp-1',
                details: [
                  {
                    path: p.path,
                    status: 'ok',
                    base: {
                      handle: 'h-base-1',
                      version: 'v1',
                      rawBytes: sampleBytes.byteLength,
                      digest: sampleDigest,
                      blockBytes: 65536,
                    },
                    head: null,
                  },
                ],
                nextCursor: null,
              },
            };
          }
          return {
            ok: true,
            result: {
              status: 'ok',
              revision: 'drev-1',
              comparisonId: 'cmp-1',
              base: 'main',
              entries: [{ path: 'index.ts', status: 'ok', add: 2, del: 1 }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            },
          };
        }
        if (req.method === 'code-collab/v3-diff-read') {
          return {
            ok: true,
            result: {
              status: 'ok',
              results: [{ index: 0, blocks: [sampleBlock], nextOffset: null }],
              nextIndex: null,
            },
          };
        }
        return { ok: false, code: 'method_unavailable', error: 'method_unavailable' };
      },
    });

    const ctx = await adapter.getVerifiedContext({
      plane: 'e2ee',
      machineId: MACHINE_ID,
      params: { sessionId: SESSION_ID },
    });
    expect(sentRequests).toHaveLength(0);
    expect(ctx).toEqual({
      status: 'ok',
      hostInstance: HOST_A,
      capabilityGeneration: 3,
      capabilities: {
        codeCollabV3E2eeBrowse: 1,
        codeCollabV3E2eeFiles: 1,
        codeCollabV3E2eeDiffList: 1,
        codeCollabV3E2eeDiff: 1,
        codeCollabV3E2eeSave: 1,
      },
    });

    const facade = createWorkspaceMachineRpcFacade({
      workspaceId: WORKSPACE_ID,
      protectedContent: true,
      targetRouter: {
        prepareTarget: async () => 'cloud',
        getTargetPlane: () => 'cloud',
        clearTarget: () => undefined,
      } as never,
      getMachineRpcClient: async () => {
        throw new Error('plaintext RPC client must not be used in protected workspace');
      },
      codeCollabV3Remote: { e2ee: adapter },
    });

    expect(
      await facade.requestCodeCollabV3Context('streams', MACHINE_ID, { sessionId: SESSION_ID })
    ).toEqual({ status: 'error', code: 'permission_denied' });

    expect(
      await facade.requestCodeCollabV3Query('e2ee', MACHINE_ID, {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 3,
        kind: 'file',
        path: 'index.ts',
        inlineBudgetBytes: 65536,
      })
    ).toMatchObject({ status: 'ok', file: { handle: 'h-file-1' } });

    expect(
      await facade.requestCodeCollabV3Read('e2ee', MACHINE_ID, {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 3,
        handle: 'h-file-1',
        offset: 0,
        length: sampleBytes.byteLength,
      })
    ).toMatchObject({ status: 'ok', nextOffset: null });

    expect(
      await facade.requestCodeCollabV3Diff('e2ee', MACHINE_ID, {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 3,
        source: { kind: 'current', scope: 'branch' },
        path: 'index.ts',
      })
    ).toMatchObject({ status: 'ok', comparisonId: 'cmp-1' });

    expect(
      await facade.requestCodeCollabV3DiffRead('e2ee', MACHINE_ID, {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 3,
        comparisonId: 'cmp-1',
        reads: [{ handle: 'h-base-1', offset: 0, length: sampleBytes.byteLength }],
      })
    ).toMatchObject({ status: 'ok', nextIndex: null });

    const status = () =>
      facade.requestCodeCollabV3Save('e2ee', MACHINE_ID, {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 3,
        op: 'status',
        saveId: 'a'.repeat(32),
      });
    expect(await status()).toEqual({ status: 'unknown' });
    writable = false;
    expect(await status()).toMatchObject({ status: 'error', code: 'permission_denied' });
    expect(sentRequests.map((r) => r.method)).toEqual([
      'code-collab/v3-query',
      'code-collab/v3-read',
      'code-collab/v3-diff',
      'code-collab/v3-diff-read',
      'code-collab/v3-save',
    ]);
  });

  it('filters Browse and Files for admin/member/guest while keeping DiffList and Diff, and disables E2EE v3 for unknown roles', async () => {
    const sampleBytes = new TextEncoder().encode('diff-body\n');
    const sampleDigest = sha256(sampleBytes);
    const sampleBlock = {
      version: 'v1',
      offset: 0,
      rawLength: sampleBytes.byteLength,
      totalBytes: sampleBytes.byteLength,
      encoding: 'raw' as const,
      encodedLength: sampleBytes.byteLength,
      blockDigest: sampleDigest,
      data: encodeCodeCollabV3Base64(sampleBytes),
    };

    let role: VerifiedE2eeMemberRole = null;
    const requestEncryptedFeature = vi.fn<
      (req: LocalMachineRpcRequest) => Promise<LocalMachineRpcResponse>
    >(async (req) => {
      if (req.method === 'code-collab/v3-diff') {
        return {
          ok: true,
          result: {
            status: 'ok',
            revision: 'drev-1',
            comparisonId: 'cmp-1',
            base: 'main',
            entries: [],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'snapshot',
          },
        };
      }
      if (req.method === 'code-collab/v3-diff-read') {
        return {
          ok: true,
          result: {
            status: 'ok',
            results: [{ index: 0, blocks: [sampleBlock], nextOffset: null }],
            nextIndex: null,
          },
        };
      }
      return { ok: false, code: 'e2ee_machine_not_owned', error: 'e2ee_machine_not_owned' };
    });

    const adapter = createE2eeCodeCollabV3ReadAdapter({
      canWrite: () => true,
      workspaceId: WORKSPACE_ID,
      getMemberRole: () => role,
      readMachineMeta: async () => ({
        protocolCapabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeFiles: 1,
          codeCollabV3E2eeDiffList: 1,
          codeCollabV3E2eeDiff: 1,
        },
        codeCollabV3E2eeContext: {
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3E2eeBrowse: 1,
            codeCollabV3E2eeFiles: 1,
            codeCollabV3E2eeDiffList: 1,
            codeCollabV3E2eeDiff: 1,
          },
        },
      }),
      requestEncryptedFeature,
    });

    expect(
      await adapter.getVerifiedContext({
        plane: 'e2ee',
        machineId: MACHINE_ID,
        params: { sessionId: SESSION_ID },
      })
    ).toBeNull();
    expect(
      await adapter.sendRequest({
        plane: 'e2ee',
        machineId: MACHINE_ID,
        method: 'code-collab/v3-diff',
        params: {
          sessionId: SESSION_ID,
          rootId: 'main',
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          source: { kind: 'current', scope: 'branch' },
        },
      })
    ).toBeNull();

    for (const nonOwner of ['guest', 'member', 'admin'] as const) {
      role = nonOwner;
      expect(
        await adapter.getVerifiedContext({
          plane: 'e2ee',
          machineId: MACHINE_ID,
          params: { sessionId: SESSION_ID },
        })
      ).toEqual({
        status: 'ok',
        hostInstance: HOST_A,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3E2eeDiffList: 1,
          codeCollabV3E2eeDiff: 1,
        },
      });

      expect(
        await adapter.sendRequest({
          plane: 'e2ee',
          machineId: MACHINE_ID,
          method: 'code-collab/v3-query',
          params: {
            sessionId: SESSION_ID,
            rootId: 'main',
            hostInstance: HOST_A,
            capabilityGeneration: 1,
            kind: 'file',
            path: 'a.ts',
          },
        })
      ).toBeNull();
      expect(
        await adapter.sendRequest({
          plane: 'e2ee',
          machineId: MACHINE_ID,
          method: 'code-collab/v3-read',
          params: {
            sessionId: SESSION_ID,
            rootId: 'main',
            hostInstance: HOST_A,
            capabilityGeneration: 1,
            handle: 'h-1',
            offset: 0,
            length: 10,
          },
        })
      ).toBeNull();

      expect(
        await adapter.sendRequest({
          plane: 'e2ee',
          machineId: MACHINE_ID,
          method: 'code-collab/v3-diff-read',
          params: {
            sessionId: SESSION_ID,
            rootId: 'main',
            hostInstance: HOST_A,
            capabilityGeneration: 1,
            comparisonId: 'cmp-1',
            reads: [{ handle: 'h-base-1', offset: 0, length: sampleBytes.byteLength }],
          },
        })
      ).toMatchObject({ status: 'ok', nextIndex: null });
    }
    expect(
      requestEncryptedFeature.mock.calls.every(
        ([req]) => req.method === 'code-collab/v3-diff' || req.method === 'code-collab/v3-diff-read'
      )
    ).toBe(true);
  });

  it('never delivers stale data or repopulates cache on mid-flight role revocation, machine invalidation, deletion, or capability withdrawal', async () => {
    const sampleBytes = new TextEncoder().encode('secret-file\n');
    const sampleDigest = sha256(sampleBytes);
    const sampleBlock = {
      version: 'v1',
      offset: 0,
      rawLength: sampleBytes.byteLength,
      totalBytes: sampleBytes.byteLength,
      encoding: 'raw' as const,
      encodedLength: sampleBytes.byteLength,
      blockDigest: sampleDigest,
      data: encodeCodeCollabV3Base64(sampleBytes),
    };

    let role: VerifiedE2eeMemberRole = 'owner';
    let meta: {
      protocolCapabilities?: Record<string, number>;
      codeCollabV3E2eeContext?: unknown;
    } | null = {
      protocolCapabilities: {
        codeCollabV3E2eeBrowse: 1,
        codeCollabV3E2eeFiles: 1,
        codeCollabV3E2eeDiffList: 1,
        codeCollabV3E2eeDiff: 1,
      },
      codeCollabV3E2eeContext: {
        hostInstance: HOST_A,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeFiles: 1,
          codeCollabV3E2eeDiffList: 1,
          codeCollabV3E2eeDiff: 1,
        },
      },
    };
    let releaseSlow: () => void = () => undefined;
    let markEnteredSlow: () => void = () => undefined;
    let enteredSlow: Promise<void> = Promise.resolve();
    let holdNext = false;
    let responseMode: 'read_ok' | 'mismatch' = 'mismatch';

    const requestEncryptedFeature = vi.fn<
      (req: LocalMachineRpcRequest) => Promise<LocalMachineRpcResponse>
    >(async () => {
      if (holdNext) {
        holdNext = false;
        markEnteredSlow();
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
      if (responseMode === 'read_ok') {
        return {
          ok: true,
          result: { status: 'ok', blocks: [sampleBlock], nextOffset: null },
        };
      }
      return {
        ok: true,
        result: {
          status: 'error',
          code: 'context_mismatch',
          hostInstance: HOST_B,
          capabilityGeneration: 5,
          capabilities: {
            codeCollabV3E2eeBrowse: 1,
            codeCollabV3E2eeFiles: 1,
            codeCollabV3E2eeDiffList: 1,
            codeCollabV3E2eeDiff: 1,
            codeCollabV3E2eeSave: 1,
          },
        },
      };
    });

    const adapter = createE2eeCodeCollabV3ReadAdapter({
      canWrite: () => true,
      workspaceId: WORKSPACE_ID,
      getMemberRole: () => role,
      readMachineMeta: async () => meta,
      requestEncryptedFeature,
    });

    responseMode = 'read_ok';
    holdNext = true;
    enteredSlow = new Promise<void>((resolve) => {
      markEnteredSlow = resolve;
    });
    const inflightRead = adapter.sendRequest({
      plane: 'e2ee',
      machineId: MACHINE_ID,
      method: 'code-collab/v3-read',
      params: {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 1,
        handle: 'h-file-1',
        offset: 0,
        length: sampleBytes.byteLength,
      },
    });
    await enteredSlow;
    role = 'member';
    releaseSlow();
    expect(await inflightRead).toEqual({
      status: 'error',
      code: 'permission_denied',
      retryable: false,
    });

    role = 'owner';
    responseMode = 'mismatch';
    holdNext = true;
    enteredSlow = new Promise<void>((resolve) => {
      markEnteredSlow = resolve;
    });
    const inflightMismatch = adapter.sendRequest({
      plane: 'e2ee',
      machineId: MACHINE_ID,
      method: 'code-collab/v3-query',
      params: {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: HOST_A,
        capabilityGeneration: 1,
        kind: 'dir',
        path: '',
      },
    });
    await enteredSlow;
    adapter.invalidateMachine(MACHINE_ID);
    releaseSlow();
    expect(await inflightMismatch).toEqual({
      status: 'error',
      code: 'context_mismatch',
      retryable: false,
    });
    expect(
      await adapter.getVerifiedContext({
        plane: 'e2ee',
        machineId: MACHINE_ID,
        params: { sessionId: SESSION_ID },
      })
    ).toMatchObject({ status: 'ok', hostInstance: HOST_A, capabilityGeneration: 1 });

    meta = null;
    expect(
      await adapter.getVerifiedContext({
        plane: 'e2ee',
        machineId: MACHINE_ID,
        params: { sessionId: SESSION_ID },
      })
    ).toBeNull();
  });
});
