import { createHash } from 'node:crypto';
import { Effect, Result } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { Bytes } from '@lody/e2ee-core/protocol';
import { makeRealtimeContentBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { copyEpochKeyBytes } from '../../e2ee-core/src/internal/foundation/epoch-key';
import {
  CODE_COLLAB_V3_E2EE_CAPABILITIES,
  E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES,
  E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES,
  e2eeCodeCollabV3RequestEnvelopeBytes,
  e2eeCodeCollabV3ResponseEnvelopeBytes,
  e2eeCodeCollabV3SealedEnvelopeBytes,
  e2eeRpcPolicy,
  isCodeCollabV3E2eeMethod,
  isE2eeFeatureMethod,
  parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta,
  type E2eeCodeCollabV3ContextSnapshot,
  type E2eeFeatureInput,
} from '@lody/shared/e2ee-rpc';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import { createE2eeCodeCollabV3Client } from '../src/e2ee-code-collab-v3';
import { e2eeRpcEnvelope } from '../src/e2ee-streams';
import { encodeE2eeRpcRequestBody } from '../src/e2ee-wire';
import { e2eeRpcResource } from '../src/e2ee-resource';
import { encryptedRpcFixture } from './fixtures/e2ee-native-fixture';

const HOST_INSTANCE = '0123456789abcdef0123456789abcdef';
const ALT_HOST_INSTANCE = 'fedcba9876543210fedcba9876543210';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function withFixture(options: { guest?: boolean; teammate?: boolean } = {}) {
  const fixture = encryptedRpcFixture(options);
  cleanups.push(fixture.close);
  return fixture;
}

describe('E2EE Feature RPC Code Collab v3', () => {
  it('enforces E2EE policy classification, local-only v3-context denial, and exact 256 KiB math', () => {
    expect(isE2eeFeatureMethod('code-collab/v3-context')).toBe(false);
    expect(e2eeRpcPolicy('code-collab/v3-context')).toBeUndefined();
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-context')).toBe(false);
    expect(isE2eeFeatureMethod('code-collab/v3-save')).toBe(true);
    expect(e2eeRpcPolicy('code-collab/v3-save')).toEqual({ lane: 'write', scope: 'machine' });

    expect(e2eeRpcPolicy('code-collab/v3-query')).toEqual({ lane: 'read', scope: 'machine' });
    expect(e2eeRpcPolicy('code-collab/v3-read')).toEqual({ lane: 'read', scope: 'machine' });
    expect(e2eeRpcPolicy('code-collab/v3-diff')).toEqual({ lane: 'read', scope: 'session-read' });
    expect(e2eeRpcPolicy('code-collab/v3-diff-read')).toEqual({
      lane: 'read',
      scope: 'session-read',
    });
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-query')).toBe(true);
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-read')).toBe(true);
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-diff')).toBe(true);
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-diff-read')).toBe(true);
    expect(isCodeCollabV3E2eeMethod('code-collab/v3-save')).toBe(true);

    expect(
      e2eeCodeCollabV3ResponseEnvelopeBytes(E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES)
    ).toBe(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES);
    expect(
      e2eeCodeCollabV3ResponseEnvelopeBytes(E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES + 1)
    ).toBe(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES + 2);
  });

  it('roundtrips v3-query and v3-diff in single frames <= 262,144 bytes and enforces original replay safety', async () => {
    const fixture = withFixture();
    const requestId = '11111111111111111111111111111111';
    const input: E2eeFeatureInput = {
      requestId,
      request: {
        workspaceId: fixture.workspaceId,
        machineId: fixture.machineId,
        method: 'code-collab/v3-query',
        params: {
          sessionId: 'sess-1',
          rootId: 'main',
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
          limit: 16,
        },
      },
    };

    const prepared = await Effect.runPromise(fixture.sender.prepareFeature(input));
    expect(prepared.frames).toHaveLength(1);
    const wireEnvelope = e2eeRpcEnvelope({ id: prepared.requestId, frame: prepared.frameHex });
    const wireBytes = new TextEncoder().encode(JSON.stringify(wireEnvelope)).byteLength;
    expect(wireBytes).toBeLessThanOrEqual(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES);
    expect(wireBytes).toBe(
      e2eeCodeCollabV3RequestEnvelopeBytes(
        'code-collab/v3-query',
        new TextEncoder().encode(JSON.stringify(input)).byteLength
      )
    );

    const replayed = await Effect.runPromise(fixture.sender.prepareFeature(input));
    expect(replayed.frameHex).toBe(prepared.frameHex);

    await expect(
      Effect.runPromise(
        fixture.sender.prepareFeature({
          ...input,
          request: {
            ...input.request,
            params: {
              ...(input.request.params as Record<string, unknown>),
              path: 'src',
            },
          } as LocalMachineRpcRequest,
        })
      )
    ).rejects.toThrow('e2ee_rpc_intent_conflict');

    const opened = await Effect.runPromise(
      fixture.receiver.openFeature(fixture.machineId, prepared.frameHex)
    );
    expect(opened?.input.request.method).toBe('code-collab/v3-query');

    const resultPayload: LocalMachineRpcResponse = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'README.md', kind: 'file' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
    };
    const responseFrames = await Effect.runPromise(
      fixture.receiver.sealFeatureResult(fixture.machineId, opened!, resultPayload)
    );
    expect(responseFrames).toHaveLength(1);
    const responseHex = Buffer.from(responseFrames[0]!).toString('hex');
    const responseWireBytes = new TextEncoder().encode(
      JSON.stringify(e2eeRpcEnvelope({ id: requestId, frame: responseHex }))
    ).byteLength;
    expect(responseWireBytes).toBeLessThanOrEqual(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES);
    expect(responseWireBytes).toBe(e2eeCodeCollabV3SealedEnvelopeBytes(responseFrames[0]!.length));

    const accepted = await Effect.runPromise(
      fixture.sender.acceptFeatureResponse(input, responseHex)
    );
    expect(accepted).toEqual(resultPayload);
  });

  it('seals a full save block once and rejects both changed originals and teammate writes', async () => {
    const fixture = withFixture({ teammate: true });
    const block = Buffer.alloc(65536, 120);
    const input: E2eeFeatureInput = {
      requestId: '8'.repeat(32),
      request: {
        workspaceId: fixture.workspaceId,
        machineId: fixture.machineId,
        method: 'code-collab/v3-save',
        params: {
          sessionId: 'sess-1',
          rootId: 'main',
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          op: 'put',
          saveId: 'a'.repeat(32),
          uploadId: 'upload-1',
          index: 0,
          data: block.toString('base64'),
          blockDigest: `sha256:${createHash('sha256').update(block).digest('hex')}`,
        },
      },
    };
    const sealed = await Effect.runPromise(fixture.sender.prepareFeature(input));
    expect(sealed.frames).toHaveLength(1);
    expect(e2eeCodeCollabV3SealedEnvelopeBytes(sealed.frameHex.length / 2)).toBeLessThanOrEqual(
      E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
    );
    const opened = await Effect.runPromise(
      fixture.receiver.openFeature(fixture.machineId, sealed.frameHex)
    );
    expect(opened?.input).toEqual(input);
    expect((await Effect.runPromise(fixture.sender.prepareFeature(input))).frameHex).toBe(
      sealed.frameHex
    );
    await expect(
      Effect.runPromise(
        fixture.native('teammate').prepareFeature({ ...input, requestId: '9'.repeat(32) })
      )
    ).rejects.toThrow('e2ee_machine_not_owned');
    await expect(
      Effect.runPromise(
        fixture.sender.prepareFeature({
          ...input,
          request: {
            ...input.request,
            params: { ...input.request.params, index: 1 },
          } as LocalMachineRpcRequest,
        })
      )
    ).rejects.toThrow('e2ee_rpc_intent_conflict');
  });

  it('rejects oversized v3 requests before sealing, bounds oversized v3 responses, and intercepts multi-part v3 frames before reassembly', async () => {
    const fixture = withFixture();

    const hugePaths = Array.from({ length: 128 }, (_, i) => `dir/${'a'.repeat(1_200)}/${i}.txt`);
    await expect(
      Effect.runPromise(
        fixture.sender.prepareFeature({
          requestId: '22222222222222222222222222222222',
          request: {
            workspaceId: fixture.workspaceId,
            machineId: fixture.machineId,
            method: 'code-collab/v3-query',
            params: {
              sessionId: 'sess-1',
              rootId: 'main',
              hostInstance: HOST_INSTANCE,
              capabilityGeneration: 1,
              kind: 'check',
              paths: hugePaths,
            },
          },
        })
      )
    ).rejects.toThrow('e2ee_feature_size');

    const smallReq: E2eeFeatureInput = {
      requestId: '33333333333333333333333333333333',
      request: {
        workspaceId: fixture.workspaceId,
        machineId: fixture.machineId,
        method: 'code-collab/v3-query',
        params: {
          sessionId: 'sess-1',
          rootId: 'main',
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
        },
      },
    };
    const prepared = await Effect.runPromise(fixture.sender.prepareFeature(smallReq));
    const opened = await Effect.runPromise(
      fixture.receiver.openFeature(fixture.machineId, prepared.frameHex)
    );
    const oversizedEntries = Array.from({ length: 128 }, (_, i) => ({
      name: `${'z'.repeat(1_200)}_${i}.txt`,
      kind: 'file' as const,
    }));
    const sealedOversized = await Effect.runPromise(
      fixture.receiver.sealFeatureResult(fixture.machineId, opened!, {
        ok: true,
        result: {
          status: 'ok',
          revision: 'rev-big',
          entries: oversizedEntries,
          nextCursor: null,
          coverage: 'complete',
          consistency: 'live',
        },
      })
    );
    expect(sealedOversized).toHaveLength(1);
    expect(e2eeCodeCollabV3SealedEnvelopeBytes(sealedOversized[0]!.length)).toBeLessThanOrEqual(
      E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
    );
    const acceptedBudgetErr = await Effect.runPromise(
      fixture.sender.acceptFeatureResponse(
        smallReq,
        Buffer.from(sealedOversized[0]!).toString('hex')
      )
    );
    expect(acceptedBudgetErr).toEqual({
      ok: true,
      result: { status: 'error', code: 'budget_too_small' },
    });

    const multiPartHex = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* makeRealtimeContentBinding({
            genesis: fixture.ledger.context.genesis,
            resource: e2eeRpcResource(fixture.machineId),
            signer: fixture.ledger.owner.ledgerSigner,
            ledger: fixture.ledger.ledger,
            readEpochKey: () =>
              Effect.sync(() =>
                Result.getOrThrow(Bytes.epochKey(copyEpochKeyBytes(fixture.ledger.secret)))
              ),
          });
          const chunk = new TextEncoder().encode('{"partial":true}');
          const params = new Uint8Array(8 + chunk.length);
          const view = new DataView(params.buffer);
          view.setUint32(0, 0);
          view.setUint32(4, 2);
          params.set(chunk, 8);
          const body = encodeE2eeRpcRequestBody({
            requestId: new Uint8Array(16).fill(0x44),
            expiresAt: Date.now() + 60_000,
            method: 'code-collab/v3-query',
            params,
          });
          const frame = yield* binding.sealRequest(body);
          return Buffer.from(frame).toString('hex');
        })
      )
    );
    await expect(
      Effect.runPromise(fixture.receiver.openFeature(fixture.machineId, multiPartHex))
    ).rejects.toThrow('e2ee_feature_part');

    await expect(
      Effect.runPromise(
        fixture.sender.prepareFeature({
          requestId: '55555555555555555555555555555555',
          request: {
            workspaceId: fixture.workspaceId,
            machineId: fixture.machineId,
            method: 'code-collab/v3-context',
            params: { sessionId: 'sess-1' },
          },
        })
      )
    ).rejects.toThrow('e2ee_feature_invalid');
  });

  it('enforces teammate machineRead denial on v3-query while permitting sessionRead v3-diff', async () => {
    const fixture = withFixture({ teammate: true });
    const teammate = fixture.native('teammate');

    await expect(
      Effect.runPromise(
        teammate.prepareFeature({
          requestId: '66666666666666666666666666666666',
          request: {
            workspaceId: fixture.workspaceId,
            machineId: fixture.machineId,
            method: 'code-collab/v3-query',
            params: {
              sessionId: 'sess-1',
              rootId: 'main',
              hostInstance: HOST_INSTANCE,
              capabilityGeneration: 1,
              kind: 'dir',
              path: '',
            },
          },
        })
      )
    ).rejects.toThrow('e2ee_machine_not_owned');

    const diffPrepared = await Effect.runPromise(
      teammate.prepareFeature({
        requestId: '77777777777777777777777777777777',
        request: {
          workspaceId: fixture.workspaceId,
          machineId: fixture.machineId,
          method: 'code-collab/v3-diff',
          params: {
            sessionId: 'sess-1',
            rootId: 'main',
            hostInstance: HOST_INSTANCE,
            capabilityGeneration: 1,
            source: { kind: 'turn', turnId: 'turn-1' },
          },
        },
      })
    );
    expect(diffPrepared.frames).toHaveLength(1);
  });

  it('facade-callable createE2eeCodeCollabV3Client gates on trusted context, blocks Save until ready, and propagates context_mismatch without downgrade', async () => {
    let trustedContext: E2eeCodeCollabV3ContextSnapshot | null = null;
    const sentMethods: string[] = [];
    const refreshedContexts: E2eeCodeCollabV3ContextSnapshot[] = [];
    let nextReply: LocalMachineRpcResponse = {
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

    const client = createE2eeCodeCollabV3Client({
      workspaceId: 'ws-1',
      getTrustedContext: async () => trustedContext,
      onContextMismatch: (_machineId, updated) => {
        refreshedContexts.push(updated);
      },
      requestEncryptedFeature: async (request) => {
        sentMethods.push(request.method);
        return nextReply;
      },
    });

    const noCtx = await client.query('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: '',
    });
    expect(noCtx).toBeNull();
    expect(sentMethods).toEqual([]);

    trustedContext = {
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      capabilities: {
        codeCollabV3E2eeBrowse: 1,
        codeCollabV3E2eeDiffList: 1,
        codeCollabV3E2eeFiles: 1,
        codeCollabV3E2eeSave: 1,
      },
    };
    expect(
      await client.resolveTrustedContext('m-1', CODE_COLLAB_V3_E2EE_CAPABILITIES.save)
    ).toEqual({ ok: false, reason: 'save_not_ready' });

    const okRes = await client.query('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: '',
    });
    expect(okRes?.status).toBe('ok');
    expect(sentMethods).toEqual(['code-collab/v3-query']);

    nextReply = { ok: false, error: 'denied', code: 'e2ee_machine_not_owned' };
    const deniedRes = await client.query('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: '',
    });
    expect(deniedRes).toEqual({
      status: 'error',
      code: 'permission_denied',
      retryable: false,
    });

    nextReply = {
      ok: true,
      result: {
        status: 'error',
        code: 'context_mismatch',
        hostInstance: ALT_HOST_INSTANCE,
        capabilityGeneration: 2,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeDiffList: 1,
        },
      },
    };
    const mismatchRes = await client.diff('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current' },
    });
    expect(mismatchRes?.status).toBe('error');
    expect(refreshedContexts).toEqual([
      {
        hostInstance: ALT_HOST_INSTANCE,
        capabilityGeneration: 2,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeDiffList: 1,
        },
      },
    ]);
  });

  it('enforces list-only field allowlist in createE2eeCodeCollabV3Client and validates trusted machine meta snapshot', async () => {
    expect(
      parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta({
        protocolCapabilities: { codeCollabV3E2eeBrowse: 1, codeCollabV3E2eeDiffList: 1 },
      })
    ).toBeNull();
    expect(
      parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta({
        codeCollabV3E2eeContext: {
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          capabilities: { codeCollabV3E2eeBrowse: 1, codeCollabV3E2eeDiffList: 1 },
        },
      })
    ).toBeNull();
    expect(
      parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta({
        protocolCapabilities: { codeCollabV3E2eeBrowse: 1, codeCollabV3E2eeSave: 1 },
        codeCollabV3E2eeContext: {
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3E2eeBrowse: 1,
            codeCollabV3E2eeDiffList: 1,
            codeCollabV3E2eeFiles: 1,
            codeCollabV3E2eeSave: 1,
          },
        },
      })
    ).toEqual({
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      capabilities: { codeCollabV3E2eeBrowse: 1 },
    });

    const sent: string[] = [];
    const client = createE2eeCodeCollabV3Client({
      workspaceId: 'ws-allowlist',
      getTrustedContext: async () => ({
        hostInstance: HOST_INSTANCE,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeDiffList: 1,
        },
      }),
      requestEncryptedFeature: async (
        req: LocalMachineRpcRequest
      ): Promise<LocalMachineRpcResponse> => {
        sent.push(req.method);
        throw new Error('Unexpected send');
      },
    });

    const fileWithoutCap = await client.query('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'file',
      path: 'README.md',
    });
    expect(fileWithoutCap).toBeNull();

    const readWithoutCap = await client.read('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      handle: 'fh_1',
      offset: 0,
      length: 64,
    });
    expect(readWithoutCap).toBeNull();

    const diffDetailWithoutCap = await client.diff('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current' },
      focusPath: 'src/main.rs',
    });
    expect(diffDetailWithoutCap).toBeNull();

    const diffReadWithoutCap = await client.diffRead('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      comparisonId: 'cmp_1',
      reads: [{ handle: 'dh_1', offset: 0, length: 64 }],
    });
    expect(diffReadWithoutCap).toBeNull();
    expect(sent).toEqual([]);
  });

  it('supports query(file), read, diff(detail), and diffRead when Files/Diff capabilities are trusted, while rejecting unadvertised saves and deltaFrom', async () => {
    const sent: LocalMachineRpcRequest[] = [];
    const digest = `sha256:${'a'.repeat(64)}`;
    const client = createE2eeCodeCollabV3Client({
      workspaceId: 'ws-body',
      getTrustedContext: async () => ({
        hostInstance: HOST_INSTANCE,
        capabilityGeneration: 1,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeDiffList: 1,
          codeCollabV3E2eeFiles: 1,
          codeCollabV3E2eeDiff: 1,
        },
      }),
      requestEncryptedFeature: async (
        req: LocalMachineRpcRequest
      ): Promise<LocalMachineRpcResponse> => {
        sent.push(req);
        if (req.method === 'code-collab/v3-query') {
          return {
            ok: true,
            result: {
              status: 'ok',
              file: {
                handle: 'fh_readme',
                version: 'v1:abc',
                rawBytes: 5,
                kind: 'text',
                format: { encoding: 'utf8', bom: false, eol: 'lf' },
                digest,
                blockBytes: 65536,
              },
            },
          };
        }
        if (req.method === 'code-collab/v3-read') {
          return {
            ok: true,
            result: {
              status: 'ok',
              blocks: [
                {
                  version: 'v1:abc',
                  offset: 0,
                  rawLength: 5,
                  totalBytes: 5,
                  encoding: 'raw',
                  encodedLength: 5,
                  blockDigest: digest,
                  data: Buffer.from('hello').toString('base64'),
                },
              ],
              nextOffset: null,
            },
          };
        }
        if (req.method === 'code-collab/v3-diff') {
          return {
            ok: true,
            result: {
              status: 'ok',
              comparisonId: 'cmp_1',
              details: [
                {
                  path: 'src/main.rs',
                  status: 'ok',
                  base: null,
                  head: {
                    handle: 'dh_head',
                    version: 'v1:head',
                    rawBytes: 5,
                    digest,
                    blockBytes: 65536,
                  },
                },
              ],
              nextCursor: null,
            },
          };
        }
        if (req.method === 'code-collab/v3-diff-read') {
          return {
            ok: true,
            result: {
              status: 'ok',
              results: [
                {
                  index: 0,
                  blocks: [
                    {
                      version: 'v1:head',
                      offset: 0,
                      rawLength: 5,
                      totalBytes: 5,
                      encoding: 'raw',
                      encodedLength: 5,
                      blockDigest: digest,
                      data: Buffer.from('hello').toString('base64'),
                    },
                  ],
                  nextOffset: null,
                },
              ],
              nextIndex: null,
            },
          };
        }
        throw new Error(`Unexpected method ${req.method}`);
      },
    });

    const fileRes = await client.query('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'file',
      path: 'README.md',
      requireDigest: true,
    });
    expect(fileRes?.status).toBe('ok');

    const readRes = await client.read('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      handle: 'fh_readme',
      offset: 0,
      length: 64,
    });
    expect(readRes?.status).toBe('ok');

    const detailRes = await client.diff('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current' },
      path: 'src/main.rs',
    });
    expect(detailRes?.status).toBe('ok');

    const diffReadRes = await client.diffRead('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      comparisonId: 'cmp_1',
      reads: [{ handle: 'dh_head', offset: 0, length: 64 }],
    });
    expect(diffReadRes?.status).toBe('ok');
    expect(sent.map((r) => r.method)).toEqual([
      'code-collab/v3-query',
      'code-collab/v3-read',
      'code-collab/v3-diff',
      'code-collab/v3-diff-read',
    ]);

    const deltaRes = await client.diff('m-1', {
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current' },
      deltaFrom: 'turn-1',
    } as never);
    expect(deltaRes).toEqual({
      status: 'error',
      code: 'invalid_request',
      retryable: false,
    });

    const saveRes = await client.callMethod(
      'm-1',
      {
        method: 'code-collab/v3-save',
        requiredCapability: CODE_COLLAB_V3_E2EE_CAPABILITIES.save,
        parseParams: (raw) => raw as { hostInstance: string; capabilityGeneration: number },
        parseResponse: (raw) => raw,
      },
      { hostInstance: HOST_INSTANCE, capabilityGeneration: 1 }
    );
    expect(saveRes).toBeNull();
    expect(sent).toHaveLength(4);
  });

  it('enforces teammate machineRead denial on v3-read while permitting sessionRead v3-diff-read in native framing', async () => {
    const fixture = withFixture({ teammate: true });
    const teammate = fixture.native('teammate');
    await expect(
      Effect.runPromise(
        teammate.prepareFeature({
          requestId: '66666666666666666666666666666666',
          request: {
            workspaceId: fixture.workspaceId,
            machineId: fixture.machineId,
            method: 'code-collab/v3-read',
            params: {
              sessionId: 'sess-1',
              rootId: 'main',
              hostInstance: HOST_INSTANCE,
              capabilityGeneration: 1,
              handle: 'fh_1',
              offset: 0,
              length: 64,
            },
          },
        })
      )
    ).rejects.toThrow('e2ee_machine_not_owned');

    const diffReadInput: E2eeFeatureInput = {
      requestId: '77777777777777777777777777777777',
      request: {
        workspaceId: fixture.workspaceId,
        machineId: fixture.machineId,
        method: 'code-collab/v3-diff-read',
        params: {
          sessionId: 'sess-1',
          rootId: 'main',
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          comparisonId: 'cmp_1',
          reads: [{ handle: 'dh_1', offset: 0, length: 64 }],
        },
      },
    };
    const prepared = await Effect.runPromise(teammate.prepareFeature(diffReadInput));
    expect(prepared.frames).toHaveLength(1);
    const wireBytes = new TextEncoder().encode(
      JSON.stringify(e2eeRpcEnvelope({ id: prepared.requestId, frame: prepared.frameHex }))
    ).byteLength;
    expect(wireBytes).toBeLessThanOrEqual(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES);
    const opened = await Effect.runPromise(
      fixture.receiver.openFeature(fixture.machineId, prepared.frameHex)
    );
    expect(opened?.input).toEqual(diffReadInput);
  });

  it('binds the encrypted response to the length-prefixed signed request frame', async () => {
    const fixture = withFixture();
    const requestId = '22222222222222222222222222222222';
    const input: E2eeFeatureInput = {
      requestId,
      request: {
        workspaceId: fixture.workspaceId,
        machineId: fixture.machineId,
        method: 'code-collab/v3-diff',
        params: {
          sessionId: 'sess-interop',
          rootId: 'main',
          hostInstance: HOST_INSTANCE,
          capabilityGeneration: 1,
          source: { kind: 'current' },
        },
      },
    };

    const prepared = await Effect.runPromise(fixture.sender.prepareFeature(input));
    expect(prepared.frames).toHaveLength(1);
    expect(e2eeRpcResource(fixture.machineId)).toBe(
      `rpc:${Buffer.from(fixture.machineId, 'utf8').toString('base64url')}`
    );

    const sealedReqBytes = Buffer.from(prepared.frameHex, 'hex');
    const openedReq = await Effect.runPromise(
      fixture.receiver.openFeature(fixture.machineId, prepared.frameHex)
    );
    expect(openedReq).not.toBeNull();
    expect(openedReq!.requestId).toBe(requestId);
    expect(openedReq!.input).toEqual(input);

    const packedReq = new Uint8Array(4 + sealedReqBytes.byteLength);
    new DataView(packedReq.buffer).setUint32(0, sealedReqBytes.byteLength, false);
    packedReq.set(sealedReqBytes, 4);
    expect(Buffer.from(openedReq!.frame).toString('hex')).toBe(
      Buffer.from(packedReq).toString('hex')
    );

    const outcome: LocalMachineRpcResponse = {
      ok: true,
      result: {
        status: 'ok',
        revision: 'rev_interop',
        coverage: 'complete',
        consistency: 'snapshot',
        base: '0000000000000000000000000000000000000000',
        comparisonId: 'cmp_interop',
        entries: [],
        nextCursor: null,
      },
    };
    const sealedResFrames = await Effect.runPromise(
      fixture.receiver.sealFeatureResult(fixture.machineId, openedReq!, outcome)
    );
    expect(sealedResFrames).toHaveLength(1);
    const sealedResHex = Buffer.from(sealedResFrames[0]!).toString('hex');
    const resEnv = e2eeRpcEnvelope({ id: requestId, frame: sealedResHex });
    expect(new TextEncoder().encode(JSON.stringify(resEnv)).byteLength).toBeLessThanOrEqual(
      E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
    );

    const accepted = await Effect.runPromise(
      fixture.sender.acceptFeatureResponse(input, sealedResHex)
    );
    expect(accepted).toEqual(outcome);

    const mutatedFrame = new Uint8Array(openedReq!.frame);
    mutatedFrame[mutatedFrame.length - 1] = (mutatedFrame[mutatedFrame.length - 1] ?? 0) ^ 0xff;
    const mismatchedFrames = await Effect.runPromise(
      fixture.receiver.sealFeatureResult(
        fixture.machineId,
        { ...openedReq!, frame: mutatedFrame },
        outcome
      )
    );
    const mismatchedDigestResHex = Buffer.from(mismatchedFrames[0]!).toString('hex');
    await expect(
      Effect.runPromise(fixture.sender.acceptFeatureResponse(input, mismatchedDigestResHex))
    ).rejects.toThrow();
  });
});
