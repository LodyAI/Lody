import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import {
  encodeCodeCollabV3Base64,
  encodeCodeCollabV3Bitmap,
  type CodeCollabV3Block,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3SaveResponse,
  type CodeCollabV3Sha256Digest,
} from '@lody/shared/code-collab-v3';
import { CodeCollabSessionFileProvider } from '../src/lib/code-collab-session-file-provider';
import { SaveTextConflictError, SaveTextTransientError } from '../src/lib/code-collab-save-errors';
import { CodeCollabV3ContextClient, type CodeCollabV3ContextOk } from '../src/lib/code-collab-v3';
import {
  decodeAndVerifyV3Block,
  locateV3FileLine,
  readV3DiffRanges,
  saveV3Text,
} from '../src/lib/code-collab-v3-content';
import { EMPTY_SESSION_FILE_ROOT_MOUNTS } from '../src/lib/session-file-root-mounts';
import { createCodeCollabRuntime } from './code-collab-test-helpers';

const HOST_A = 'a'.repeat(32);
const SESSION_ID = 'session-v3-content' as SessionId;

function sha256(bytes: Uint8Array): CodeCollabV3Sha256Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makeRawBlock(
  bytes: Uint8Array,
  offset: number,
  totalBytes: number,
  version = 'v1'
): CodeCollabV3Block {
  return {
    version,
    offset,
    rawLength: bytes.byteLength,
    totalBytes,
    encoding: 'raw',
    encodedLength: bytes.byteLength,
    blockDigest: sha256(bytes),
    data: encodeCodeCollabV3Base64(bytes),
  };
}

function makeGzipBlock(
  rawBytes: Uint8Array,
  offset: number,
  totalBytes: number,
  version = 'v1'
): CodeCollabV3Block {
  const compressed = new Uint8Array(gzipSync(rawBytes));
  return {
    version,
    offset,
    rawLength: rawBytes.byteLength,
    totalBytes,
    encoding: 'gzip',
    encodedLength: compressed.byteLength,
    blockDigest: sha256(rawBytes),
    data: encodeCodeCollabV3Base64(compressed),
  };
}

function makeFullContext(
  capabilities: Record<string, number> = {
    codeCollabV3LocalBrowse: 1,
    codeCollabV3LocalDiffList: 1,
    codeCollabV3LocalFiles: 1,
    codeCollabV3LocalDiff: 1,
    codeCollabV3LocalSave: 1,
  },
  hostInstance = HOST_A,
  capabilityGeneration = 1
): CodeCollabV3ContextOk {
  return {
    status: 'ok',
    hostInstance,
    capabilityGeneration,
    capabilities,
  };
}

describe('Code Collab v3 Stage 2 content engine & provider integration', () => {
  it('decodes raw and single-member gzip blocks while rejecting multi-member gzip, trailing bytes, digest mismatch, and zstd', async () => {
    const payload = new TextEncoder().encode('const greeting = "hello world";\r\n'.repeat(10));
    const rawBlock = makeRawBlock(payload, 0, payload.byteLength);
    expect(await decodeAndVerifyV3Block(rawBlock)).toEqual(payload);

    const gzBlock = makeGzipBlock(payload, 0, payload.byteLength);
    expect(await decodeAndVerifyV3Block(gzBlock)).toEqual(payload);

    const part1 = new Uint8Array(gzipSync(payload.subarray(0, 20)));
    const part2 = new Uint8Array(gzipSync(payload.subarray(20)));
    const concat = new Uint8Array(part1.byteLength + part2.byteLength);
    concat.set(part1, 0);
    concat.set(part2, part1.byteLength);
    await expect(
      decodeAndVerifyV3Block({
        ...gzBlock,
        encodedLength: concat.byteLength,
        data: encodeCodeCollabV3Base64(concat),
      })
    ).rejects.toThrow();

    const validGz = new Uint8Array(gzipSync(payload));
    const withTrailing = new Uint8Array(validGz.byteLength + 2);
    withTrailing.set(validGz, 0);
    withTrailing[validGz.byteLength] = 0xde;
    withTrailing[validGz.byteLength + 1] = 0xad;
    await expect(
      decodeAndVerifyV3Block({
        ...gzBlock,
        encodedLength: withTrailing.byteLength,
        data: encodeCodeCollabV3Base64(withTrailing),
      })
    ).rejects.toThrow();

    await expect(
      decodeAndVerifyV3Block({
        ...rawBlock,
        blockDigest: `sha256:${'0'.repeat(64)}`,
      })
    ).rejects.toThrow('digest');

    await expect(
      decodeAndVerifyV3Block({
        ...rawBlock,
        encoding: 'zstd',
      })
    ).rejects.toThrow('zstd');
  });

  it('lazily previews partial files as read-only paged-text without requireDigest, jumps via locateLine, supports explicit fullEdit with BOM/CRLF, and clears caches on revocation', async () => {
    const content = '\uFEFFline1\r\nline2\r\nline3\r\n';
    const contentBytes = new TextEncoder().encode(content);
    const contentDigest = sha256(contentBytes);
    const part1 = contentBytes.subarray(0, 10);
    const part2 = contentBytes.subarray(10);

    const legacyPreview = vi.fn(async () => {
      throw new Error('legacy previewFile must not be called when v3 Files is active');
    });
    const legacySave = vi.fn(async () => {
      throw new Error('legacy saveText must not be called for truncated v3 preview');
    });
    let revoked = false;
    const queries: Array<Record<string, unknown>> = [];
    const reads: unknown[] = [];

    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async (params): Promise<CodeCollabV3QueryResponse> => {
          queries.push(params as Record<string, unknown>);
          if (revoked) return { status: 'error', code: 'permission_denied' };
          if (params.kind === 'file' && params.locateLine !== undefined) {
            if (!params.seekCursor) {
              return { status: 'ok', version: 'v1', seekCursor: 'seek-1' };
            }
            return { status: 'ok', version: 'v1', line: params.locateLine, offset: 10 };
          }
          if (params.kind === 'file' && params.knownDigest === contentDigest) {
            return { status: 'unchanged', version: 'v1' };
          }
          return {
            status: 'ok',
            file: {
              handle: 'h-file-1',
              version: 'v1',
              rawBytes: contentBytes.byteLength,
              kind: 'text',
              format: { encoding: 'utf8', bom: true, eol: 'crlf' },
              ...(params.kind === 'file' && params.requireDigest ? { digest: contentDigest } : {}),
              blockBytes: 10,
            },
            inlineBlocks: [makeRawBlock(part1, 0, contentBytes.byteLength, 'v1')],
            nextOffset: 10,
          };
        },
        read: async (params): Promise<CodeCollabV3ReadResponse> => {
          reads.push(params);
          if (revoked) return { status: 'error', code: 'permission_denied' };
          const slice = contentBytes.subarray(params.offset, params.offset + params.length);
          return {
            status: 'ok',
            blocks: [makeGzipBlock(slice, params.offset, contentBytes.byteLength, 'v1')],
            nextOffset: null,
          };
        },
        diff: async () => ({ status: 'error', code: 'unavailable' }),
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({
          sessionId: SESSION_ID,
          previewFile: legacyPreview,
          saveText: legacySave,
        }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    const preview = await provider.openFile('src/main.ts');
    expect(preview.status).toBe('ready');
    expect(queries[0]?.requireDigest).toBeUndefined();
    expect(reads).toHaveLength(0);
    if (preview.status === 'ready') {
      expect(preview.entry.readonly).toBe(true);
      expect(preview.snapshot.kind).toBe('paged-text');
      if (preview.snapshot.kind === 'paged-text') {
        expect(await preview.snapshot.source.locateLine?.(2)).toBe(10);
      }
    }
    const refusedSave = await provider.saveText('src/main.ts', 'truncated!');
    expect(refusedSave.status).toBe('unavailable');
    expect(legacySave).not.toHaveBeenCalled();

    const controller = new AbortController();
    const opened = await provider.openFile('src/main.ts', {
      previewSignal: controller.signal,
      fullEdit: true,
    });
    expect(opened.status).toBe('ready');
    if (opened.status === 'ready') {
      expect(opened.snapshot).toEqual({ kind: 'text', text: content, eol: 'crlf' });
      expect(opened.entry.hasBom).toBe(true);
      expect(opened.entry.readonly).toBe(false);
    }
    expect(legacyPreview).not.toHaveBeenCalled();
    expect(reads).toHaveLength(1);

    expect(await provider.checkTextChanged('src/main.ts')).toEqual({
      status: 'up_to_date',
      path: 'src/main.ts',
      digest: contentDigest,
    });

    expect(
      await locateV3FileLine({
        client,
        sessionId: SESSION_ID,
        filePath: 'src/main.ts',
        mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
        line: 2,
      })
    ).toEqual({ status: 'found', version: 'v1', line: 2, offset: 10 });

    revoked = true;
    const denied = await provider.openFile('src/main.ts');
    expect(denied.status).toBe('unavailable');
    if (denied.status === 'unavailable') {
      expect(denied.reason).toBe('permission-denied');
    }
    expect(legacyPreview).not.toHaveBeenCalled();
  });

  it('supports single-file inlinePatch diff, viewport batch prefetch, and diff-read short-read continuation', async () => {
    const oldText = 'const a = 1;\n';
    const newText = 'const a = 2;\n';
    const oldBytes = new TextEncoder().encode(oldText);
    const newBytes = new TextEncoder().encode(newText);
    const patchText = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-const a = 1;',
      '+const a = 2;',
      '',
    ].join('\n');
    const patchBytes = new TextEncoder().encode(patchText);

    const diffCalls: unknown[] = [];
    const diffReadCalls: unknown[] = [];

    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async (params): Promise<CodeCollabV3DiffResponse> => {
          diffCalls.push(params);
          if (params.path === 'src/a.ts') {
            return {
              status: 'ok',
              comparisonId: 'cmp-turn-1',
              details: [
                {
                  path: 'src/a.ts',
                  status: 'ok',
                  base: {
                    handle: 'h-base',
                    version: 'v1',
                    rawBytes: oldBytes.byteLength,
                    digest: sha256(oldBytes),
                    blockBytes: 65536,
                  },
                  head: {
                    handle: 'h-head',
                    version: 'v2',
                    rawBytes: newBytes.byteLength,
                    digest: sha256(newBytes),
                    blockBytes: 65536,
                  },
                  inlinePatch: {
                    segment: {
                      handle: 'h-patch-0',
                      version: 'vp1',
                      segmentIndex: 0,
                      oldStartLine: 1,
                      oldLineCount: 1,
                      newStartLine: 1,
                      newLineCount: 1,
                      rawBytes: patchBytes.byteLength,
                      blockBytes: 65536,
                      digest: sha256(patchBytes),
                    },
                    blocks: [makeGzipBlock(patchBytes, 0, patchBytes.byteLength, 'vp1')],
                  },
                },
              ],
              nextCursor: null,
            };
          }
          return { status: 'error', code: 'not_found' };
        },
        diffRead: async (params): Promise<CodeCollabV3DiffReadResponse> => {
          diffReadCalls.push(params);
          const first = params.reads[0]!;
          const src = first.handle === 'h-base' ? oldBytes : newBytes;
          const slice = src.subarray(first.offset, Math.min(src.byteLength, first.offset + 6));
          const nextOffset =
            first.offset + slice.byteLength < Math.min(src.byteLength, first.offset + first.length)
              ? first.offset + slice.byteLength
              : null;
          return {
            status: 'ok',
            results: [
              {
                index: 0,
                blocks: [makeRawBlock(slice, first.offset, src.byteLength, 'v1')],
                nextOffset,
              },
            ],
            nextIndex: nextOffset !== null ? 0 : params.reads.length > 1 ? 1 : null,
          };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    const diffRes = await provider.getDiff('src/a.ts', 'turn-1');
    expect(diffRes.status).toBe('ready-parsed');
    expect(diffCalls).toHaveLength(1);
    expect(diffReadCalls).toHaveLength(0);

    if (diffRes.status === 'ready-parsed' && diffRes.loadDiffFiles) {
      const files = await diffRes.loadDiffFiles({} as never);
      expect(files.oldFile?.contents).toBe(oldText);
      expect(files.newFile?.contents).toBe(newText);
      expect(diffReadCalls.length).toBeGreaterThanOrEqual(4);
    }

    const batchClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        diffRead: async (): Promise<CodeCollabV3DiffReadResponse> => ({
          status: 'ok',
          results: [
            { index: 0, error: { code: 'handle_expired' } },
            {
              index: 1,
              blocks: [makeRawBlock(newBytes, 0, newBytes.byteLength, 'v2')],
              nextOffset: null,
            },
          ],
          nextIndex: null,
        }),
      },
    });
    const batchOut = await readV3DiffRanges({
      client: batchClient,
      sessionId: SESSION_ID,
      rootId: 'main',
      comparisonId: 'cmp-turn-1',
      reads: [
        { handle: 'h-expired', offset: 0, length: 5 },
        { handle: 'h-head', offset: 0, length: newBytes.byteLength },
      ],
    });
    expect(batchOut).toEqual({
      status: 'ok',
      outcomes: [
        { status: 'error', code: 'handle_expired' },
        { status: 'ok', bytes: newBytes },
      ],
    });
  });

  it('handles chunked save with reconnect status bitmap resume, preserves draft on unknown/conflict, and reads conflict diskRef on demand (including stale B->C)', async () => {
    const bigText = 'x'.repeat(150_000);
    const bigBytes = new TextEncoder().encode(bigText);
    const baseDigest = sha256(new TextEncoder().encode('old'));
    const newDigest = sha256(bigBytes);

    const ops: string[] = [];
    const receivedIndices = new Set<number>();
    let droppedOnce = false;
    const chunkClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params: CodeCollabV3SaveRequest): Promise<CodeCollabV3SaveResponse | null> => {
          ops.push(`${params.op}${params.op === 'put' ? `:${params.index}` : ''}`);
          if (params.op === 'begin') {
            return {
              status: 'ok',
              uploadId: 'up-1',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
            };
          }
          if (params.op === 'put') {
            if (params.index === 1 && !droppedOnce) {
              droppedOnce = true;
              return null; // Simulated dropped ack on block 1
            }
            receivedIndices.add(params.index);
            return { status: 'ok', index: params.index, accepted: true };
          }
          if (params.op === 'status') {
            return {
              status: 'uploading',
              uploadId: 'up-1',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
              receivedBitmap: encodeCodeCollabV3Bitmap(3, receivedIndices),
            };
          }
          if (params.op === 'commit') {
            expect([...receivedIndices].sort()).toEqual([0, 1, 2]);
            return {
              status: 'ok',
              version: 'v-big-2',
              digest: newDigest,
              rawBytes: bigBytes.byteLength,
            };
          }
          return { status: 'error', code: 'invalid_request' };
        },
      },
    });

    const chunkSaveRes = await saveV3Text({
      client: chunkClient,
      sessionId: SESSION_ID,
      filePath: 'src/big.ts',
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
      baseVersion: 'v-big-1',
      baseDigest,
      text: bigText,
      format: { encoding: 'utf8', eol: 'lf', bom: false },
    });
    expect(chunkSaveRes).toMatchObject({
      status: 'ok',
      receipt: { version: 'v-big-2', digest: newDigest, rawBytes: bigBytes.byteLength },
    });
    expect(ops).toContain('begin');
    expect(ops).toContain('status');
    expect(ops).toContain('commit');
    expect(ops.filter((o) => o === 'put:0')).toHaveLength(1);

    const textA = 'version A\n';
    const textB = 'version B\n';
    const textC = 'version C\n';
    const draft = 'user draft\n';
    const bytesA = new TextEncoder().encode(textA);
    const bytesB = new TextEncoder().encode(textB);
    const bytesC = new TextEncoder().encode(textC);
    const digestA = sha256(bytesA);
    const digestB = sha256(bytesB);
    const digestC = sha256(bytesC);

    let diskState: 'A' | 'B' | 'C' = 'A';
    let readCalls = 0;
    const legacySave = vi.fn(async () => {
      throw new Error('legacy saveText must not be called');
    });

    const providerClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async (params): Promise<CodeCollabV3QueryResponse> => {
          if (params.kind !== 'file') return { status: 'error', code: 'invalid_request' };
          const currentBytes = diskState === 'A' ? bytesA : diskState === 'B' ? bytesB : bytesC;
          const currentVersion = `v-${diskState}`;
          const currentDigest = diskState === 'A' ? digestA : diskState === 'B' ? digestB : digestC;
          return {
            status: 'ok',
            file: {
              handle: `h-${diskState}`,
              version: currentVersion,
              rawBytes: currentBytes.byteLength,
              kind: 'text',
              format: { encoding: 'utf8', eol: 'lf', bom: false },
              digest: currentDigest,
              blockBytes: 65536,
            },
            inlineBlocks: [makeRawBlock(currentBytes, 0, currentBytes.byteLength, currentVersion)],
            nextOffset: null,
          };
        },
        read: async (params): Promise<CodeCollabV3ReadResponse> => {
          readCalls += 1;
          if (params.handle === 'h-disk-B' && diskState === 'C') {
            return { status: 'error', code: 'stale' };
          }
          const currentBytes = diskState === 'B' ? bytesB : bytesC;
          return {
            status: 'ok',
            blocks: [makeRawBlock(currentBytes, 0, currentBytes.byteLength, `v-${diskState}`)],
            nextOffset: null,
          };
        },
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse> => {
          if (params.op === 'single') {
            if (diskState !== 'A' && params.baseVersion === 'v-A') {
              return {
                status: 'conflict',
                reason: 'digest_mismatch',
                baseDigest: params.baseDigest,
                diskDigest: digestB,
                diskState: 'readable',
                diskRef: {
                  handle: 'h-disk-B',
                  version: 'v-B',
                  rawBytes: bytesB.byteLength,
                  digest: digestB,
                  blockBytes: 65536,
                },
              };
            }
            if (params.baseVersion === 'v-C') {
              return {
                status: 'ok',
                version: 'v-saved',
                digest: params.newDigest,
                rawBytes: params.rawBytes,
              };
            }
          }
          if (params.op === 'status') {
            return { status: 'unknown' };
          }
          return { status: 'error', code: 'unavailable' };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID, saveText: legacySave }),
        v3: { client: providerClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    await provider.openFile('src/note.md');
    diskState = 'B';
    let conflictId: string | undefined;
    try {
      await provider.saveText('src/note.md', draft);
      expect.fail('Expected SaveTextConflictError');
    } catch (error) {
      expect(error).toBeInstanceOf(SaveTextConflictError);
      conflictId = (error as SaveTextConflictError).conflictId;
    }
    expect(conflictId).toBeDefined();
    expect(readCalls).toBe(0);

    provider.updateV3Runtime(undefined);
    await expect(
      provider.resolveSaveConflict('src/note.md', {
        conflictId: conflictId!,
        resolution: 'override',
      })
    ).rejects.toThrow('Code Collab context changed.');
    expect(legacySave).not.toHaveBeenCalled();
    provider.updateV3Runtime({ client: providerClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS });
    diskState = 'C';
    const emitted: string[] = [];
    provider.subscribeText('src/note.md', (t) => emitted.push(t));
    await provider.resolveSaveConflict('src/note.md', {
      conflictId: conflictId!,
      resolution: 'load_with_conflicts',
    });
    expect(readCalls).toBe(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toContain('version C');
    expect(emitted[0]).toContain('user draft');
    expect(legacySave).not.toHaveBeenCalled();

    const unknownClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({
          status: 'ok',
          file: {
            handle: 'h-1',
            version: 'v1',
            rawBytes: bytesA.byteLength,
            kind: 'text',
            format: { encoding: 'utf8', eol: 'lf', bom: false },
            digest: digestA,
            blockBytes: 65536,
          },
          inlineBlocks: [makeRawBlock(bytesA, 0, bytesA.byteLength, 'v1')],
          nextOffset: null,
        }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse | null> => {
          if (params.op === 'single') return null; // Connection dropped
          if (params.op === 'status') return { status: 'unknown' };
          return { status: 'error', code: 'unavailable' };
        },
      },
    });
    const unknownProvider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID, saveText: legacySave }),
        v3: { client: unknownClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });
    await unknownProvider.openFile('src/note.md');
    await expect(unknownProvider.saveText('src/note.md', draft)).rejects.toThrow(
      SaveTextTransientError
    );
    await expect(unknownProvider.saveText('src/note.md', draft)).rejects.toThrow(
      SaveTextTransientError
    );
    expect(legacySave).not.toHaveBeenCalled();
  });

  it('rejects forged commit/status receipts, invalid resume uploadId/blockBytes/bitmap, and rejected put promises', async () => {
    const bigText = 'y'.repeat(150_000);
    const bigBytes = new TextEncoder().encode(bigText);
    const baseDigest = sha256(new TextEncoder().encode('base'));
    const wrongDigest = `sha256:${'f'.repeat(64)}` as CodeCollabV3Sha256Digest;

    const forgedCommitClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse> => {
          if (params.op === 'begin') {
            return {
              status: 'ok',
              uploadId: 'up-forged',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
            };
          }
          if (params.op === 'put') {
            return { status: 'ok', index: params.index, accepted: true };
          }
          if (params.op === 'commit') {
            return {
              status: 'ok',
              version: 'v-forged',
              digest: wrongDigest,
              rawBytes: bigBytes.byteLength,
            };
          }
          return { status: 'unknown' };
        },
      },
    });
    const forgedCommitRes = await saveV3Text({
      client: forgedCommitClient,
      sessionId: SESSION_ID,
      filePath: 'src/forged.ts',
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
      baseVersion: 'v1',
      baseDigest,
      text: bigText,
      format: { encoding: 'utf8', eol: 'lf', bom: false },
    });
    expect(forgedCommitRes).toMatchObject({ status: 'error', code: 'digest_mismatch' });

    let commitCalled = false;
    let statusCalled = false;
    const rejectedPutClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse> => {
          if (params.op === 'begin') {
            return {
              status: 'ok',
              uploadId: 'up-rej',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
            };
          }
          if (params.op === 'put') {
            throw new Error('simulated transport rejection');
          }
          if (params.op === 'commit') {
            commitCalled = true;
            return {
              status: 'ok',
              version: 'v2',
              digest: sha256(bigBytes),
              rawBytes: bigBytes.byteLength,
            };
          }
          statusCalled = true;
          return { status: 'unknown' };
        },
      },
    });
    const rejRes = await saveV3Text({
      client: rejectedPutClient,
      sessionId: SESSION_ID,
      filePath: 'src/rej.ts',
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
      baseVersion: 'v1',
      baseDigest,
      text: bigText,
      format: { encoding: 'utf8', eol: 'lf', bom: false },
    });
    expect(commitCalled).toBe(false);
    expect(statusCalled).toBe(true);
    expect(rejRes).toMatchObject({ status: 'unknown' });

    let putCountAfterResume = 0;
    const badBitmapClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse | null> => {
          if (params.op === 'begin') {
            return {
              status: 'ok',
              uploadId: 'up-bm',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
            };
          }
          if (params.op === 'put') {
            putCountAfterResume += 1;
            return null;
          }
          if (params.op === 'status') {
            return {
              status: 'uploading',
              uploadId: 'up-bm',
              blockBytes: 65536,
              expiresAt: Date.now() + 600_000,
              receivedBitmap: encodeCodeCollabV3Base64(new Uint8Array([0x08])),
            };
          }
          return { status: 'unknown' };
        },
      },
    });
    const bmRes = await saveV3Text({
      client: badBitmapClient,
      sessionId: SESSION_ID,
      filePath: 'src/bm.ts',
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
      baseVersion: 'v1',
      baseDigest,
      text: bigText,
      format: { encoding: 'utf8', eol: 'lf', bom: false },
      maxPutConcurrency: 1,
    });
    expect(bmRes).toMatchObject({ status: 'error', code: 'invalid_request' });
    expect(putCountAfterResume).toBe(1);

    const forgedConflictClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (): Promise<CodeCollabV3SaveResponse> => ({
          status: 'conflict',
          reason: 'digest_mismatch',
          baseDigest: wrongDigest,
          diskState: 'readable_text',
        }),
      },
    });
    const conflictRes = await saveV3Text({
      client: forgedConflictClient,
      sessionId: SESSION_ID,
      filePath: 'src/c.ts',
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
      baseVersion: 'v1',
      baseDigest,
      text: 'small',
      format: { encoding: 'utf8', eol: 'lf', bom: false },
    });
    expect(conflictRes).toMatchObject({ status: 'error', code: 'digest_mismatch' });
  });

  it('prevents unchanged from adopting a new baseline for a conflicted draft and fences context changes', async () => {
    const bytesA = new TextEncoder().encode('version A\n');
    const digestA = sha256(bytesA);
    const bytesB = new TextEncoder().encode('version B\n');
    const digestB = sha256(bytesB);
    let queryMode: 'initial' | 'unchanged' = 'initial';
    let lastSaveBaseVersion: string | undefined;

    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async (): Promise<CodeCollabV3QueryResponse> => {
          if (queryMode === 'unchanged') {
            return { status: 'unchanged', version: 'v-NEW-SHOULD-NOT-ADOPT' };
          }
          return {
            status: 'ok',
            file: {
              handle: 'h-1',
              version: 'v-A',
              rawBytes: bytesA.byteLength,
              kind: 'text',
              format: { encoding: 'utf8', eol: 'lf', bom: false },
              digest: digestA,
              blockBytes: 65536,
            },
            inlineBlocks: [makeRawBlock(bytesA, 0, bytesA.byteLength, 'v-A')],
            nextOffset: null,
          };
        },
        diff: async () => ({ status: 'error', code: 'unavailable' }),
        save: async (params): Promise<CodeCollabV3SaveResponse> => {
          if (params.op === 'single') {
            lastSaveBaseVersion = params.baseVersion;
            return {
              status: 'conflict',
              reason: 'digest_mismatch',
              baseDigest: params.baseDigest,
              diskDigest: digestB,
              diskState: 'readable_text',
            };
          }
          return { status: 'unknown' };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    await provider.openFile('src/draft.ts');
    await expect(provider.saveText('src/draft.ts', 'dirty draft')).rejects.toThrow(
      SaveTextConflictError
    );
    expect(lastSaveBaseVersion).toBe('v-A');

    queryMode = 'unchanged';
    await provider.openFile('src/draft.ts');

    await expect(provider.saveText('src/draft.ts', 'dirty draft 2')).rejects.toThrow(
      SaveTextConflictError
    );
    expect(lastSaveBaseVersion).toBe('v-A');

    const bigBytes = new TextEncoder().encode('z'.repeat(150_000));
    let readCallsAfterEpoch = 0;
    const pagedClient = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext({}, 'b'.repeat(32), 2),
        query: async () => ({
          status: 'ok',
          file: {
            handle: 'h-old-epoch',
            version: 'v1',
            rawBytes: bigBytes.byteLength,
            kind: 'text',
            blockBytes: 65536,
          },
          inlineBlocks: [makeRawBlock(bigBytes.subarray(0, 65536), 0, bigBytes.byteLength, 'v1')],
          nextOffset: null,
        }),
        read: async () => {
          readCallsAfterEpoch += 1;
          return { status: 'error', code: 'unavailable' };
        },
        diff: async () => ({ status: 'error', code: 'unavailable' }),
      },
    });
    const pagedProvider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client: pagedClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });
    const lazyRes = await pagedProvider.openFile('src/large.ts');
    expect(lazyRes.status).toBe('ready');
    if (lazyRes.status === 'ready' && lazyRes.snapshot.kind === 'paged-text') {
      await pagedClient.refreshContext();
      await expect(
        lazyRes.snapshot.source.readPage(1, new AbortController().signal)
      ).rejects.toThrow('File context changed');
      expect(readCallsAfterEpoch).toBe(0);
    }
  });

  it('loads multi-segment and cursor-paged v3 diffs on demand without silent truncation, rejects cross-page version mismatch, and exposes explicit full-file comparison', async () => {
    const oldBytes = new TextEncoder().encode('line1\nline2\nline3\nline4\nline5\n');
    const newBytes = new TextEncoder().encode('LINE1\nline2\nLINE3\nline4\nLINE5\n');
    const oldDigest = sha256(oldBytes);
    const newDigest = sha256(newBytes);

    const seg0Text = [
      'diff --git a/src/multi.ts b/src/multi.ts',
      '--- a/src/multi.ts',
      '+++ b/src/multi.ts',
      '@@ -1,2 +1,2 @@',
      '-line1',
      '+LINE1',
      ' line2',
      '',
    ].join('\n');
    const seg1Text = ['@@ -3,2 +3,2 @@', '-line3', '+LINE3', ' line4', ''].join('\n');
    const seg2Text = ['@@ -5,1 +5,1 @@', '-line5', '+LINE5', ''].join('\n');
    const seg0Bytes = new TextEncoder().encode(seg0Text);
    const seg1Bytes = new TextEncoder().encode(seg1Text);
    const seg2Bytes = new TextEncoder().encode(seg2Text);

    const diffCalls: Array<Record<string, unknown>> = [];
    const diffReadHandles: string[] = [];
    let corruptCrossPage = false;

    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async (params): Promise<CodeCollabV3DiffResponse> => {
          diffCalls.push(params as Record<string, unknown>);
          if (params.path === 'src/multi.ts' && !params.cursor) {
            return {
              status: 'ok',
              comparisonId: 'cmp-multi-1',
              details: [
                {
                  path: 'src/multi.ts',
                  status: 'ok',
                  base: {
                    handle: 'h-base',
                    version: 'v1',
                    rawBytes: oldBytes.byteLength,
                    digest: oldDigest,
                    blockBytes: 65536,
                  },
                  head: {
                    handle: 'h-head',
                    version: 'v2',
                    rawBytes: newBytes.byteLength,
                    digest: newDigest,
                    blockBytes: 65536,
                  },
                  inlinePatch: {
                    segment: {
                      comparisonId: 'cmp-multi-1',
                      path: 'src/multi.ts',
                      handle: 'h-seg-0',
                      version: 'vp0',
                      segmentIndex: 0,
                      oldStartLine: 1,
                      oldLineCount: 2,
                      newStartLine: 1,
                      newLineCount: 2,
                      rawBytes: seg0Bytes.byteLength,
                      blockBytes: 65536,
                      digest: sha256(seg0Bytes),
                    },
                    blocks: [makeRawBlock(seg0Bytes, 0, seg0Bytes.byteLength, 'vp0')],
                  },
                  patch: {
                    status: 'available',
                    segments: [
                      {
                        comparisonId: 'cmp-multi-1',
                        path: 'src/multi.ts',
                        handle: 'h-seg-1',
                        version: 'vp1',
                        segmentIndex: 1,
                        oldStartLine: 3,
                        oldLineCount: 2,
                        newStartLine: 3,
                        newLineCount: 2,
                        rawBytes: seg1Bytes.byteLength,
                        blockBytes: 65536,
                        digest: sha256(seg1Bytes),
                      },
                    ],
                    nextCursor: 'patch-cur-2',
                  },
                },
              ],
              nextCursor: null,
            };
          }
          if (params.path === 'src/multi.ts' && params.cursor === 'patch-cur-2') {
            return {
              status: 'ok',
              comparisonId: corruptCrossPage ? 'cmp-multi-STALE' : 'cmp-multi-1',
              details: [
                {
                  path: 'src/multi.ts',
                  status: 'ok',
                  base: {
                    handle: 'h-base',
                    version: 'v1',
                    rawBytes: oldBytes.byteLength,
                    digest: oldDigest,
                    blockBytes: 65536,
                  },
                  head: {
                    handle: 'h-head',
                    version: 'v2',
                    rawBytes: newBytes.byteLength,
                    digest: newDigest,
                    blockBytes: 65536,
                  },
                  patch: {
                    status: 'available',
                    segments: [
                      {
                        comparisonId: 'cmp-multi-1',
                        path: 'src/multi.ts',
                        handle: 'h-seg-2',
                        version: 'vp2',
                        segmentIndex: 2,
                        oldStartLine: 5,
                        oldLineCount: 1,
                        newStartLine: 5,
                        newLineCount: 1,
                        rawBytes: seg2Bytes.byteLength,
                        blockBytes: 65536,
                        digest: sha256(seg2Bytes),
                      },
                    ],
                    nextCursor: null,
                  },
                },
              ],
              nextCursor: null,
            };
          }
          return { status: 'error', code: 'not_found' };
        },
        diffRead: async (params): Promise<CodeCollabV3DiffReadResponse> => {
          const handle = params.reads[0]!.handle;
          diffReadHandles.push(handle);
          const map: Record<string, Uint8Array> = {
            'h-seg-1': seg1Bytes,
            'h-seg-2': seg2Bytes,
            'h-base': oldBytes,
            'h-head': newBytes,
          };
          const src = map[handle];
          if (!src) return { status: 'error', code: 'handle_expired' };
          return {
            status: 'ok',
            results: [
              {
                index: 0,
                blocks: [makeRawBlock(src, 0, src.byteLength, 'v1')],
                nextOffset: null,
              },
            ],
            nextIndex: null,
          };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    // First open loads ONLY segment 0 (0 diff-read calls, 1 diff call), surfaces hasMore + loadMore.
    const first = await provider.getDiff('src/multi.ts', 'turn-multi');
    expect(first.status).toBe('ready-parsed');
    expect(diffCalls).toHaveLength(1);
    expect(diffReadHandles).toEqual([]);
    if (first.status !== 'ready-parsed') return;
    expect(first.fileDiff.hunks).toHaveLength(1);
    expect(first.patchContinuation?.hasMore).toBe(true);
    expect(first.patchContinuation?.loadedSegments).toBe(1);

    // Explicit loadMore fetches segment 1 via diff-read (still hasMore due to nextCursor).
    const second = await first.patchContinuation!.loadMore();
    expect(second.status).toBe('ready-parsed');
    expect(diffReadHandles).toEqual(['h-seg-1']);
    if (second.status !== 'ready-parsed') return;
    expect(second.fileDiff.hunks).toHaveLength(2);
    expect(second.patchContinuation?.hasMore).toBe(true);
    expect(second.patchContinuation?.loadedSegments).toBe(2);

    // Cross-page comparisonId mismatch is rejected cleanly without mixing versions.
    corruptCrossPage = true;
    const mismatch = await second.patchContinuation!.loadMore();
    expect(mismatch.status).toBe('unavailable');
    corruptCrossPage = false;

    // Valid cursor continuation fetches segment 2 and completes (patchContinuation becomes undefined).
    const third = await second.patchContinuation!.loadMore();
    expect(third.status).toBe('ready-parsed');
    expect(diffReadHandles).toEqual(['h-seg-1', 'h-seg-2']);
    if (third.status === 'ready-parsed') {
      expect(third.fileDiff.hunks).toHaveLength(3);
      expect(third.patchContinuation).toBeUndefined();
    }

    // Explicit user-chosen full-file comparison works on demand.
    const full = await first.patchContinuation!.loadFullComparison!();
    expect(full.status).toBe('ready');
    if (full.status === 'ready') {
      expect(full.oldSnapshot).toEqual({
        kind: 'text',
        text: 'line1\nline2\nline3\nline4\nline5\n',
      });
      expect(full.newSnapshot).toEqual({
        kind: 'text',
        text: 'LINE1\nline2\nLINE3\nline4\nLINE5\n',
      });
    }
  });

  it('coalesces viewport prefetch and concurrent getDiff into one batch RPC without double-firing and discards stale cross-comparison batches', async () => {
    const patchA = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-a1',
      '+a2',
      '',
    ].join('\n');
    const patchB = [
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1 +1 @@',
      '-b1',
      '+b2',
      '',
    ].join('\n');
    const patchABytes = new TextEncoder().encode(patchA);
    const patchBBytes = new TextEncoder().encode(patchB);

    let currentComparison = 'cmp-1';
    const batchDiffCalls: string[][] = [];
    const singleDiffCalls: string[] = [];
    let releaseOldBatch: () => void = () => undefined;
    let holdFirstBatch = false;

    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async () => ({ status: 'error', code: 'unavailable' }),
        diff: async (params): Promise<CodeCollabV3DiffResponse> => {
          // List mode
          if (!params.path && !params.paths) {
            return {
              status: 'ok',
              revision: `rev-${currentComparison}`,
              comparisonId: currentComparison,
              base: 'main',
              entries: [
                { path: 'src/a.ts', status: 'ok', add: 1, del: 1 },
                { path: 'src/b.ts', status: 'ok', add: 1, del: 1 },
              ],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            };
          }
          // Batch detail mode
          if (params.paths) {
            batchDiffCalls.push([...params.paths]);
            if (holdFirstBatch) {
              holdFirstBatch = false;
              await new Promise<void>((resolve) => {
                releaseOldBatch = resolve;
              });
            }
            return {
              status: 'ok',
              comparisonId: params.comparisonId!,
              details: params.paths.map((p) => {
                const bytes = p === 'src/a.ts' ? patchABytes : patchBBytes;
                return {
                  path: p,
                  status: 'ok' as const,
                  base: {
                    handle: `h-base-${params.comparisonId}-${p}`,
                    version: params.comparisonId!,
                    rawBytes: 3,
                    digest: sha256(new TextEncoder().encode('old')),
                    blockBytes: 65536,
                  },
                  head: {
                    handle: `h-head-${params.comparisonId}-${p}`,
                    version: params.comparisonId!,
                    rawBytes: 3,
                    digest: sha256(new TextEncoder().encode(params.comparisonId!)),
                    blockBytes: 65536,
                  },
                  patch: {
                    status: 'available' as const,
                    segments: [
                      {
                        comparisonId: params.comparisonId!,
                        path: p,
                        handle: `h-patch-${p}`,
                        version: params.comparisonId!,
                        segmentIndex: 0,
                        oldStartLine: 1,
                        oldLineCount: 1,
                        newStartLine: 1,
                        newLineCount: 1,
                        rawBytes: bytes.byteLength,
                        blockBytes: 65536,
                        digest: sha256(bytes),
                      },
                    ],
                    nextCursor: null,
                  },
                };
              }),
              nextCursor: null,
            };
          }
          // Single-file detail mode
          singleDiffCalls.push(`${params.comparisonId ?? 'none'}:${params.path}`);
          return {
            status: 'ok',
            comparisonId: currentComparison,
            details: [
              {
                path: params.path!,
                status: 'ok',
                base: {
                  handle: `h-single-base-${currentComparison}`,
                  version: currentComparison,
                  rawBytes: 3,
                  digest: sha256(new TextEncoder().encode('old')),
                  blockBytes: 65536,
                },
                head: {
                  handle: `h-single-head-${currentComparison}`,
                  version: currentComparison,
                  rawBytes: 3,
                  digest: sha256(new TextEncoder().encode(currentComparison)),
                  blockBytes: 65536,
                },
                inlinePatch: {
                  segment: {
                    comparisonId: currentComparison,
                    path: params.path!,
                    handle: 'h-single-patch',
                    version: currentComparison,
                    segmentIndex: 0,
                    oldStartLine: 1,
                    oldLineCount: 1,
                    newStartLine: 1,
                    newLineCount: 1,
                    rawBytes: patchABytes.byteLength,
                    blockBytes: 65536,
                    digest: sha256(patchABytes),
                  },
                  blocks: [makeRawBlock(patchABytes, 0, patchABytes.byteLength, currentComparison)],
                },
              },
            ],
            nextCursor: null,
          };
        },
        diffRead: async (params): Promise<CodeCollabV3DiffReadResponse> => {
          const handle = params.reads[0]!.handle;
          const bytes = handle === 'h-patch-src/a.ts' ? patchABytes : patchBBytes;
          return {
            status: 'ok',
            results: [
              {
                index: 0,
                blocks: [makeRawBlock(bytes, 0, bytes.byteLength, params.comparisonId)],
                nextOffset: null,
              },
            ],
            nextIndex: null,
          };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    // 1. Load initial list for cmp-1, then start prefetchViewportDiffs and concurrent getDiffs.
    await provider.getAllChangesDiff(undefined, 'branch');
    const prefetchPromise = provider.prefetchViewportDiffs(['src/a.ts', 'src/b.ts'], {
      allChangesScope: 'branch',
    });
    const [diffA, diffB] = await Promise.all([
      provider.getDiff('src/a.ts', undefined, undefined, { allChangesScope: 'branch' }),
      provider.getDiff('src/b.ts', undefined, undefined, { allChangesScope: 'branch' }),
    ]);
    await prefetchPromise;

    expect(diffA.status).toBe('ready-parsed');
    expect(diffB.status).toBe('ready-parsed');
    // Exactly 1 batch RPC and 0 duplicate per-file RPCs!
    expect(batchDiffCalls).toEqual([['src/a.ts', 'src/b.ts']]);
    expect(singleDiffCalls).toEqual([]);

    // 2. Late old-comparison batch response arriving after cmp-1 -> cmp-2 refresh is discarded!
    holdFirstBatch = true;
    const lateOldBatch = provider.prefetchViewportDiffs(['src/a.ts'], {
      allChangesScope: 'branch',
    });
    // Advance to cmp-2 while cmp-1 batch is still in flight.
    currentComparison = 'cmp-2';
    await provider.getAllChangesDiff(undefined, 'branch');
    releaseOldBatch();
    await lateOldBatch;

    // Now getDiff for cmp-2 must NOT hit the stale cmp-1 batch entry; it fetches cmp-2 cleanly.
    const diffA2 = await provider.getDiff('src/a.ts', undefined, undefined, {
      allChangesScope: 'branch',
    });
    expect(diffA2.status).toBe('ready-parsed');
    expect(singleDiffCalls).toEqual(['cmp-2:src/a.ts']);
  });

  it('routes absolute and home-rooted paths through File Preview v3 instead of v3 workspace-relative file queries', async () => {
    const v3Bytes = new TextEncoder().encode('from-v3\n');
    const client = new CodeCollabV3ContextClient({
      plane: 'local',
      sessionId: SESSION_ID,
      initialContext: makeFullContext(),
      transport: {
        requestContext: async () => makeFullContext(),
        query: async (params): Promise<CodeCollabV3QueryResponse> => {
          if (params.kind !== 'file' || params.path !== 'src/main.ts') {
            return { status: 'error', code: 'invalid_request' };
          }
          return {
            status: 'ok',
            file: {
              handle: 'h-main',
              version: 'v1',
              rawBytes: v3Bytes.byteLength,
              kind: 'text',
              format: { encoding: 'utf8', bom: false, eol: 'lf' },
              digest: sha256(v3Bytes),
              blockBytes: 65536,
            },
            inlineBlocks: [makeRawBlock(v3Bytes, 0, v3Bytes.byteLength, 'v1')],
            nextOffset: null,
          };
        },
        read: async () => ({ status: 'ok', blocks: [], nextOffset: null }),
        diff: async () => ({ status: 'error', code: 'unavailable' }),
      },
    });
    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    const signal = new AbortController().signal;
    for (const externalPath of ['D:/work/models/scene.txt', '/tmp/exported.txt', '~/notes.md']) {
      const opened = await provider.openFile(externalPath, { previewSignal: signal });
      expect(opened.status).toBe('ready');
      if (opened.status === 'ready') {
        expect(opened.snapshot).toEqual({ kind: 'text', text: 'one\n', eol: 'lf' });
      }
    }
    const relative = await provider.openFile('src/main.ts', { previewSignal: signal });
    expect(relative.status).toBe('ready');
    if (relative.status === 'ready') {
      expect(relative.snapshot).toEqual({ kind: 'text', text: 'from-v3\n', eol: 'lf' });
    }
  });

  it('streams > 5 MiB binary previews and downloads via requireDigest: false while preserving 25 MiB Office and 10 MiB text ceilings', async () => {
    const sixMiB = 6 * 1024 * 1024;
    const thirtyMiB = 30 * 1024 * 1024;
    const twelveMiB = 12 * 1024 * 1024;
    const mp4Bytes = new Uint8Array(sixMiB);
    mp4Bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
    mp4Bytes.set([0x54, 0x41, 0x49, 0x4c], sixMiB - 4);

    const queryCalls: Array<{ path: string; requireDigest?: boolean }> = [];
    const readHandles: string[] = [];

    const client = new CodeCollabV3ContextClient({
      plane: 'streams',
      sessionId: SESSION_ID,
      initialContext: makeFullContext({
        codeCollabV3StreamsBrowse: 1,
        codeCollabV3StreamsFiles: 1,
      }),
      transport: {
        requestContext: async () => null,
        query: async (params): Promise<CodeCollabV3QueryResponse> => {
          if (params.kind !== 'file') return { status: 'error', code: 'invalid_request' };
          queryCalls.push({ path: params.path, requireDigest: params.requireDigest });
          if (params.path === 'media/clip.mp4' || params.path === 'files/archive.zip') {
            if (params.requireDigest !== false) {
              return { status: 'error', code: 'too_large' };
            }
            return {
              status: 'ok',
              file: {
                handle: `h-${params.path}`,
                version: 'v-mp4',
                rawBytes: sixMiB,
                kind: 'binary',
                blockBytes: 65536,
              },
            };
          }
          if (params.path === 'docs/deck.docx') {
            if (params.requireDigest !== false) {
              return { status: 'error', code: 'too_large' };
            }
            return {
              status: 'ok',
              file: {
                handle: 'h-docx',
                version: 'v-docx',
                rawBytes: thirtyMiB,
                kind: 'binary',
                blockBytes: 65536,
              },
            };
          }
          if (params.path === 'logs/huge.txt') {
            if (params.requireDigest !== false) {
              return { status: 'error', code: 'too_large' };
            }
            return {
              status: 'ok',
              file: {
                handle: 'h-txt',
                version: 'v-txt',
                rawBytes: twelveMiB,
                kind: 'binary',
                blockBytes: 65536,
              },
            };
          }
          return { status: 'error', code: 'file_not_found' };
        },
        read: async (params): Promise<CodeCollabV3ReadResponse> => {
          readHandles.push(params.handle);
          const end = Math.min(sixMiB, params.offset + params.length);
          const slice = mp4Bytes.subarray(params.offset, end);
          return {
            status: 'ok',
            blocks: [makeRawBlock(slice, params.offset, sixMiB, 'v-mp4')],
            nextOffset: null,
          };
        },
        diff: async () => ({ status: 'error', code: 'unavailable' }),
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ sessionId: SESSION_ID }),
        v3: { client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      },
    });

    const signal = new AbortController().signal;

    // 1. Active viewer opens 6 MiB .mp4: preview gets too_large -> retries requireDigest: false -> streams chunks.
    const openedMp4 = await provider.openFile('media/clip.mp4', { previewSignal: signal });
    expect(openedMp4.status).toBe('ready');
    if (openedMp4.status === 'ready') {
      expect(openedMp4.snapshot.kind).toBe('binary');
      if (openedMp4.snapshot.kind === 'binary') {
        expect(openedMp4.snapshot.bytes?.byteLength).toBe(sixMiB);
        expect(Array.from(openedMp4.snapshot.bytes!.subarray(0, 8))).toEqual([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
        ]);
        expect(Array.from(openedMp4.snapshot.bytes!.subarray(sixMiB - 4))).toEqual([
          0x54, 0x41, 0x49, 0x4c,
        ]);
      }
    }
    expect(queryCalls).toEqual([
      { path: 'media/clip.mp4', requireDigest: undefined },
      { path: 'media/clip.mp4', requireDigest: false },
    ]);

    // 2. Office > 25 MiB (30 MiB .docx) fails closed with blob-too-large before issuing any v3-read.
    readHandles.length = 0;
    const openedDocx = await provider.openFile('docs/deck.docx', { previewSignal: signal });
    expect(openedDocx).toMatchObject({ status: 'unavailable', reason: 'blob-too-large' });
    expect(readHandles).toEqual([]);

    // 3. Normal text > 10 MiB does NOT retry with requireDigest: false and stays text-too-large.
    queryCalls.length = 0;
    const openedTxt = await provider.openFile('logs/huge.txt', { previewSignal: signal });
    expect(openedTxt).toMatchObject({ status: 'unavailable', reason: 'text-too-large' });
    expect(queryCalls).toEqual([{ path: 'logs/huge.txt', requireDigest: undefined }]);

    // 4. downloadFile on a 6 MiB .zip streams full bytes via v3 requireDigest: false + v3-read.
    const downloaded = await provider.downloadFile('files/archive.zip', signal);
    expect(downloaded?.byteLength).toBe(sixMiB);
    expect(Array.from(downloaded!.subarray(sixMiB - 4))).toEqual([0x54, 0x41, 0x49, 0x4c]);
  });
});
