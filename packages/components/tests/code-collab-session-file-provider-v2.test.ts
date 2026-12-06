import { createHash, webcrypto } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { DiffBlobCache, DIFF_BLOB_CACHE_DB } from '../src/lib/diff-blob-cache';
import { readDiffBlob } from '../src/lib/diff-blob-client';
import { hydratePartialDiff } from '@pierre/diffs';
import {
  CODE_COLLAB_DIFF_BLOB_LIMITS,
  CODE_COLLAB_ON_DEMAND_QUERY_LIMITS,
  type CodeCollabDiffManifestEntry,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabDiffBlobKey,
  type CodeCollabV2FileDigest,
  type CodeCollabV2OpenTextOk,
  type CodeCollabV2RefreshTextResponse,
  type CodeCollabV2SaveTextResponse,
  type FilePreviewV3Ok,
  type FilePreviewV3Response,
  type SessionId,
} from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  checkMultiRootSessionPaths,
  createFileLinkPathCheckController,
  mergeMultiRootSearchResults,
  searchMultiRootSessionFiles,
} from '../src/lib/code-collab-on-demand';
import {
  CodeCollabSessionFileProvider,
  createCodeCollabSessionFileProviderTextState,
  type CodeCollabSessionFileProviderRuntime,
} from '../src/lib/code-collab-session-file-provider';
import { SaveTextConflictError } from '../src/lib/code-collab-save-errors';
import {
  type SessionFileOpenResult,
  type SessionFileProviderState,
  createFakeSessionFileProvider,
  type SessionFileProviderEntry,
} from '../src/lib/session-file-provider';
import {
  normalizePinnedProviderOpenResult,
  refreshPinnedProviderFileViewerTab,
} from '../src/lib/session-file-provider-open-result';
import { resolveSessionFileProviderOpenPath } from '../src/lib/session-file-provider-symlink';
import { loadSessionFileQuickOpenItems } from '../src/components/sessions/session-file-quick-open';
import { buildMentionFilePathsEntryFromProviderEntries } from '../src/components/mentions/mention-project-file-source';
import { buildFileTreeFromSessionFileProviderEntries } from '../src/hooks/use-code-session';
import { createSessionFileProviderFromSource } from '../src/lib/session-file-provider-selection';
import { decideCodeCollabLiveTextUpdate } from '../src/lib/code-collab-live-text-update';
import { sessionFileOpenResultToContentLoadResult } from '../src/lib/session-file-content-snapshot';
import {
  LocalProjectRpcFileProvider,
  type LocalProjectFileTransport,
} from '../src/lib/local-project-rpc-file-provider';

describe('code-collab-session-file-provider-v2', () => {
  const SESSION_ID = 'session-v2' as SessionId;
  const DIGEST_1 = `sha256:${'1'.repeat(64)}` as CodeCollabV2FileDigest;
  const DIGEST_2 = `sha256:${'2'.repeat(64)}` as CodeCollabV2FileDigest;

  function textResult(
    status: 'ok' | 'updated',
    text: string,
    digest: CodeCollabV2FileDigest,
    path = 'src/app.ts'
  ): CodeCollabV2OpenTextOk | Extract<CodeCollabV2RefreshTextResponse, { status: 'updated' }> {
    return {
      status,
      path,
      digest,
      text: {
        encoding: 'plain',
        text,
        rawBytes: new TextEncoder().encode(text).byteLength,
      },
      format: {
        encoding: 'utf8',
        eol: 'lf',
      },
    };
  }

  function previewOk(
    text: string,
    digest: CodeCollabV2FileDigest,
    path = 'src/app.ts'
  ): FilePreviewV3Ok {
    return {
      status: 'ok',
      v: 3,
      path,
      digest,
      kind: 'text',
      content: {
        encoding: 'utf8-plain',
        text,
        rawBytes: new TextEncoder().encode(text).byteLength,
      },
      format: { eol: 'lf' },
      sizeBytes: new TextEncoder().encode(text).byteLength,
      readonly: true,
    };
  }

  function previewBinary(path: string, bytes: Uint8Array, mimeType: string): FilePreviewV3Ok {
    return {
      status: 'ok',
      v: 3,
      path,
      digest: DIGEST_1,
      kind: 'binary',
      content: {
        encoding: 'base64',
        data: btoa(String.fromCharCode(...bytes)),
        rawBytes: bytes.byteLength,
      },
      mimeType,
      sizeBytes: bytes.byteLength,
      readonly: true,
    };
  }

  function createRuntime(
    overrides: Partial<CodeCollabSessionFileProviderRuntime> = {}
  ): CodeCollabSessionFileProviderRuntime {
    return {
      sessionId: SESSION_ID,
      previewFile: vi.fn(async (path: string, knownDigest?: string) =>
        knownDigest === DIGEST_1
          ? ({
              status: 'unchanged',
              v: 3,
              path,
              digest: DIGEST_1,
              sizeBytes: 4,
            } satisfies FilePreviewV3Response)
          : previewOk('one\n', DIGEST_1, path)
      ),
      openText: vi.fn(async () => textResult('ok', 'one\n', DIGEST_1) as CodeCollabV2OpenTextOk),
      refreshText: vi.fn(async () => ({
        status: 'up_to_date',
        path: 'src/app.ts',
        digest: DIGEST_1,
      })),
      saveText: vi.fn(async () => ({
        status: 'ok',
        path: 'src/app.ts',
        digest: DIGEST_2,
        rawBytes: 0,
      })),
      openCurrentDiff: vi.fn(async () => ({
        status: 'ok',
        path: 'src/app.ts',
        oldSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'one\n',
            rawBytes: 4,
          },
        },
        newSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'one\ntwo\n',
            rawBytes: 8,
          },
        },
        add: 1,
        del: 0,
      })),
      openTurnDiff: vi.fn(async () => ({
        status: 'ok',
        path: 'src/app.ts',
        turnId: 'turn-1',
        oldSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'turn old\n',
            rawBytes: 9,
          },
        },
        newSnapshot: {
          kind: 'text',
          text: {
            encoding: 'plain',
            text: 'turn new\n',
            rawBytes: 9,
          },
        },
        add: 1,
        del: 1,
      })),
      lspDefinition: vi.fn(async () => ({ status: 'unsupported', code: 'lsp_not_wired' })),
      lspReferences: vi.fn(async () => ({ status: 'unsupported', code: 'lsp_not_wired' })),
      ...overrides,
    };
  }

  describe('Content-addressed diff transport', () => {
    it.each([false, true])(
      'keeps an unavailable historical turn unavailable with blob transport %s',
      async (supported) => {
        const message = 'Historical contents are unavailable';
        const provider = new CodeCollabSessionFileProvider({
          runtime: createRuntime({
            diffBlobTransportOptions: async () => ({
              supported,
              scope: 'synthetic',
              persist: false,
            }),
            openTurnDiff: async (path, turnId) => ({
              status: 'unavailable',
              path,
              turnId,
              reason: 'turn_unavailable',
              message,
            }),
            openDiffManifest: async (args) => {
              expect(args.turnId).toBe('turn-2');
              return { status: 'unavailable', reason: 'turn_unavailable', message };
            },
            readDiffBlob: async () => {
              throw new Error('An unavailable turn has no readable body.');
            },
          }),
        });
        // The runtime's current comparison is readable and includes later edits.
        // Returning it here would change this result into a ready diff.
        expect(await provider.getDiff('src/app.ts', 'turn-2')).toEqual({
          status: 'unavailable',
          path: 'src/app.ts',
          reason: 'metadata-only',
          message,
        });
      }
    );

    it('retains permission refusals for both single-file and All Changes blob reads', async () => {
      const provider = new CodeCollabSessionFileProvider({
        runtime: createRuntime({
          diffBlobTransportOptions: async () => ({
            supported: true,
            scope: 'synthetic',
            persist: false,
          }),
          openDiffManifest: async () => ({
            status: 'error',
            code: 'permission_denied',
            message: 'Guest diff access is unavailable.',
          }),
          readDiffBlob: async () => {
            throw new Error('A refused manifest must not read bodies.');
          },
        }),
      });
      expect(await provider.getDiff('a.ts')).toMatchObject({
        status: 'unavailable',
        reason: 'permission-denied',
        message: 'Guest diff access is unavailable.',
      });
      expect(await provider.getAllChangesDiff()).toMatchObject({
        status: 'unavailable',
        reason: 'permission-denied',
        message: 'Guest diff access is unavailable.',
      });
    });

    it('loads a legacy daemon’s complete list when file bodies exceed the inline budget', async () => {
      let truncated = false;
      const provider = new CodeCollabSessionFileProvider({
        runtime: createRuntime({
          openAllChangesDiff: async () => ({
            status: 'ok',
            base: 'base',
            entries: [
              { path: truncated ? 'large.ts' : 'live.ts', status: 'deferred', add: 1, del: 0 },
            ],
            truncated,
          }),
        }),
      });
      expect(await provider.refreshChangedFiles()).toMatchObject({ files: [{ path: 'live.ts' }] });
      truncated = true;
      expect(await provider.refreshChangedFiles()).toMatchObject({ files: [{ path: 'large.ts' }] });
      expect(await provider.listChangedFiles()).toMatchObject({ files: [{ path: 'large.ts' }] });
    });

    it('requests a large file patch when opened after loading its change-list metadata', async () => {
      let patchBytes = 0;
      const patch = '--- large.ts\n+++ large.ts\n@@ -1,1 +1,1 @@\n-before\n+after\n';
      const provider = new CodeCollabSessionFileProvider({
        runtime: createRuntime({
          diffBlobTransportOptions: async () => ({
            supported: true,
            scope: 'test',
            persist: false,
          }),
          openDiffManifest: async (request) => {
            if (request.path) patchBytes += Buffer.byteLength(patch);
            return {
              status: 'ok',
              entries: [
                {
                  path: 'large.ts',
                  status: 'ok',
                  base: { key: DIGEST_1, rawBytes: 300_000, format: { encoding: 'utf8' } },
                  head: { key: DIGEST_2, rawBytes: 300_000, format: { encoding: 'utf8' } },
                  add: 1,
                  del: 1,
                  ...(request.path ? { hunks: patch } : {}),
                },
              ],
              nextCursor: null,
            };
          },
          readDiffBlob: async () => {
            throw new Error('The bounded patch is sufficient.');
          },
        }),
      });
      expect(await provider.refreshChangedFiles()).toMatchObject({
        files: [{ path: 'large.ts', add: 1, del: 1 }],
      });
      expect(patchBytes).toBe(0);
      expect(await provider.getDiff('large.ts')).toMatchObject({
        status: 'ready-parsed',
        newTextLength: 300_000,
      });
      expect(patchBytes).toBe(Buffer.byteLength(patch));
    });

    it('uses the first complete list while a newer comparison is pending', async () => {
      let firstRequest = true;
      const firstReply = Promise.withResolvers<CodeCollabOpenDiffManifestResponse>();
      const nextReply = Promise.withResolvers<CodeCollabOpenDiffManifestResponse>();
      const firstEntered = Promise.withResolvers<void>();
      const nextEntered = Promise.withResolvers<void>();
      const provider = new CodeCollabSessionFileProvider({
        allChanges: { 'partial-index.ts': true },
        runtime: createRuntime({
          diffBlobTransportOptions: async () => ({
            supported: true,
            scope: 'test',
            persist: false,
          }),
          openDiffManifest: () => {
            if (firstRequest) {
              firstRequest = false;
              firstEntered.resolve();
              return firstReply.promise;
            }
            nextEntered.resolve();
            return nextReply.promise;
          },
          readDiffBlob: async () => {
            throw new Error('No bodies needed.');
          },
        }),
      });
      const first = provider.refreshChangedFiles();
      await firstEntered.promise;
      const next = provider.getAllChangesDiff();
      await nextEntered.promise;
      firstReply.resolve({
        status: 'ok',
        entries: [{ path: 'full.ts', status: 'binary', base: null, head: null }],
        nextCursor: null,
      });
      expect(await first).toMatchObject({ files: [{ path: 'full.ts' }] });
      nextReply.resolve({ status: 'ok', entries: [], nextCursor: null });
      await next;
      expect(await provider.listChangedFiles()).toMatchObject({ files: [] });
    });

    it('publishes only a complete successful Branch list and fences late or failed comparisons', async () => {
      let resolveOld: ((value: unknown) => void) | undefined;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let request = 0;
      let mode: 'ready' | 'failed' | 'partial-failure' = 'ready';
      const provider = new CodeCollabSessionFileProvider({
        allChanges: { 'stale-index.ts': { diff: [1, 1] } },
        runtime: createRuntime({
          diffBlobTransportOptions: async () => ({
            supported: true,
            scope: 'synthetic',
            persist: false,
          }),
          openDiffManifest: async (input) => {
            request++;
            if (request === 1)
              return (await new Promise((resolve) => {
                resolveOld = resolve;
                markEntered();
              })) as never;
            if (mode === 'partial-failure' && !input.cursor)
              return { status: 'ok', entries: [], nextCursor: 'next-page' };
            if (mode === 'failed' || mode === 'partial-failure')
              return { status: 'error', code: 'permission_denied' };
            return {
              status: 'ok',
              base: 'base',
              entries:
                input.scope === 'uncommitted'
                  ? []
                  : [{ path: 'live.ts', status: 'binary', base: null, head: null, add: 1, del: 0 }],
              nextCursor: null,
            };
          },
          readDiffBlob: async () => {
            throw new Error('No bodies needed.');
          },
        }),
      });
      let observed: Awaited<ReturnType<typeof provider.listChangedFiles>> | undefined;
      const unsubscribe = provider.subscribeChangedFiles(() => {
        void provider.listChangedFiles().then((value) => {
          observed = value;
        });
      });
      expect(await provider.listChangedFiles()).toMatchObject({
        files: [{ path: 'stale-index.ts' }],
      });
      const old = provider.getAllChangesDiff();
      await entered;
      expect(await provider.getAllChangesDiff()).toMatchObject({
        status: 'ready',
        entries: [{ path: 'live.ts' }],
      });
      expect(await provider.listChangedFiles()).toMatchObject({
        files: [{ path: 'live.ts', add: 1, del: 0 }],
      });
      expect(observed).toMatchObject({ files: [{ path: 'live.ts' }] });
      resolveOld!({ status: 'ok', entries: [], nextCursor: null });
      await old;
      expect(await provider.listChangedFiles()).toMatchObject({ files: [{ path: 'live.ts' }] });
      await provider.getAllChangesDiff(undefined, 'uncommitted');
      expect(await provider.listChangedFiles()).toMatchObject({ files: [{ path: 'live.ts' }] });
      mode = 'partial-failure';
      expect(await provider.getAllChangesDiff()).toMatchObject({ status: 'unavailable' });
      expect(await provider.listChangedFiles()).toMatchObject({ files: [{ path: 'live.ts' }] });
      mode = 'failed';
      await provider.getAllChangesDiff();
      expect(await provider.listChangedFiles()).toMatchObject({ files: [{ path: 'live.ts' }] });
      unsubscribe();
    });

    it.each(['expired', 'edited', 'reverted', 'base-changed'])(
      'renews hydration handles with consistent context after %s',
      async (mode) => {
        const changed = mode === 'edited';
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('Blob', NodeBlob);
        try {
          const blobs = new Map<CodeCollabDiffBlobKey, Buffer>();
          const blob = (text: string) => {
            const bytes = Buffer.from(text);
            const key =
              `sha256:${createHash('sha256').update(bytes).digest('hex')}` as CodeCollabDiffBlobKey;
            blobs.set(key, bytes);
            return { key, rawBytes: bytes.length, format: { encoding: 'utf8' as const } };
          };
          const before = Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join('');
          let after = before.replace('line 50', 'first50');
          let base = blob(before);
          let head = blob(after);
          const authorized = new Set<CodeCollabDiffBlobKey>();
          const provider = new CodeCollabSessionFileProvider({
            runtime: createRuntime({
              diffBlobTransportOptions: async () => ({
                supported: true,
                scope: 'synthetic',
                persist: false,
              }),
              openDiffManifest: async () => {
                authorized.add(base.key);
                authorized.add(head.key);
                return {
                  status: 'ok',
                  entries: [
                    {
                      path: 'a.ts',
                      status: after === before ? 'not_changed' : 'ok',
                      base,
                      head,
                      hunks: after.includes('later80')
                        ? '--- a.ts\n+++ a.ts\n@@ -80,3 +80,3 @@\n line 79\n-line 80\n+later80\n line 81\n'
                        : '--- a.ts\n+++ a.ts\n@@ -50,3 +50,3 @@\n line 49\n-line 50\n+first50\n line 51\n',
                    },
                  ],
                  nextCursor: null,
                };
              },
              readDiffBlob: async (key, offset) => {
                if (!authorized.has(key)) return { status: 'error', code: 'stale' };
                const bytes = blobs.get(key)!;
                return {
                  offset,
                  length: bytes.length - offset,
                  totalBytes: bytes.length,
                  encoding: 'gzip-base64',
                  data: gzipSync(bytes.subarray(offset)).toString('base64'),
                };
              },
            }),
          });
          const partial = await provider.getDiff(
            'a.ts',
            mode === 'expired' ? 'immutable-turn' : undefined
          );
          if (partial.status !== 'ready-parsed' || !partial.loadDiffFiles)
            throw new Error('Expected partial.');
          authorized.clear(); // Same effect as handle TTL expiry or a daemon restart.
          if (changed) {
            after = before.replace('line 80', 'later80');
            head = blob(after);
          }
          if (mode === 'base-changed') base = blob(before.replace('line 80', 'baseline80'));
          if (mode === 'reverted') {
            after = before;
            head = base;
          }
          if (mode !== 'expired') {
            await expect(partial.loadDiffFiles(partial.fileDiff)).rejects.toMatchObject({
              code: 'diff_changed',
            });
            // The originally displayed patch must keep its original coordinates.
            expect(partial.fileDiff.hunks[0]?.additionStart).toBe(50);
          } else {
            const files = await partial.loadDiffFiles(partial.fileDiff);
            hydratePartialDiff('merge', partial.fileDiff, files);
            expect(files.newFile.contents).toBe(after);
            expect(partial.fileDiff.additionLines.join('')).toBe(after);
            expect(
              partial.fileDiff.hunks.some(
                (hunk) => hunk.additionStart <= 51 && hunk.additionStart + hunk.additionCount > 51
              )
            ).toBe(true);
          }
          expect(await provider.getDiff('a.ts')).toMatchObject({
            status: mode === 'reverted' ? 'unavailable' : 'ready-parsed',
          });
        } finally {
          vi.unstubAllGlobals();
        }
      }
    );
    it('revalidates live metadata despite unchanged index generations and transfers only changed bodies', async () => {
      vi.stubGlobal('crypto', webcrypto);
      vi.stubGlobal('Blob', NodeBlob);
      try {
        const textState = createCodeCollabSessionFileProviderTextState();
        const contents = new Map<CodeCollabDiffBlobKey, Buffer>();
        const blob = (text: string) => {
          const bytes = Buffer.from(text);
          const key =
            `sha256:${createHash('sha256').update(bytes).digest('hex')}` as CodeCollabDiffBlobKey;
          contents.set(key, bytes);
          return { key, rawBytes: bytes.length, format: { encoding: 'utf8' as const } };
        };
        const old = blob('原始🙂\r\n');
        let current = blob('第一🙂\r\n');
        const other = blob('other\n');
        const entries = (): CodeCollabDiffManifestEntry[] => [
          { path: 'a.ts', status: 'ok', base: old, head: current, add: 1, del: 1 },
          { path: 'b.ts', status: 'ok', base: null, head: other, add: 1, del: 0 },
          {
            path: 'blocked.ts',
            status: 'unavailable',
            base: null,
            head: null,
            error: {
              status: 'error',
              code: 'permission_denied',
              message: 'Synthetic file refusal.',
            },
          },
          { path: 'link', status: 'binary', base: null, head: null },
        ];
        let sentBytes = 0;
        const manifestRequests: (string | undefined)[] = [];
        const runtime = createRuntime({
          diffBlobTransportOptions: async () => ({
            supported: true,
            scope: 'workspace',
            persist: false,
          }),
          openDiffManifest: async (request) => {
            manifestRequests.push(request.path);
            return {
              status: 'ok',
              base: 'base',
              entries: entries().filter(
                (entry) => request.path === undefined || entry.path === request.path
              ),
              nextCursor: null,
            };
          },
          readDiffBlob: async (key, offset) => {
            const bytes = contents.get(key);
            if (!bytes) throw new Error('Unknown blob.');
            const page = bytes.subarray(offset, offset + 3);
            sentBytes += page.length;
            return {
              offset,
              length: page.length,
              totalBytes: bytes.length,
              encoding: 'gzip-base64',
              data: gzipSync(page).toString('base64'),
            };
          },
        });
        const options = {
          runtime,
          textState,
          allChanges: {
            'a.ts': { diff: [1, 1] as [number, number] },
            'b.ts': { diff: [1, 0] as [number, number] },
          },
          generations: { 'a.ts': '1', 'b.ts': '1' },
        };
        const first = new CodeCollabSessionFileProvider(options);
        const manifest = await first.getAllChangesDiff();
        expect(manifest).toMatchObject({
          status: 'ready',
          entries: [
            { path: 'a.ts', diff: { status: 'deferred' } },
            { path: 'b.ts', diff: { status: 'deferred' } },
            {
              path: 'blocked.ts',
              diff: {
                status: 'unavailable',
                reason: 'permission-denied',
                message: 'Synthetic file refusal.',
              },
            },
            {
              path: 'link',
              diff: {
                status: 'ready',
                oldSnapshot: { kind: 'binary' },
                newSnapshot: { kind: 'binary' },
              },
            },
          ],
        });
        expect(sentBytes).toBe(0);
        expect(await first.getDiff('a.ts')).toMatchObject({
          status: 'ready',
          oldSnapshot: { text: '原始🙂\r\n' },
          newSnapshot: { text: '第一🙂\r\n' },
        });
        const firstBytes = old.rawBytes + current.rawBytes;
        expect(sentBytes).toBe(firstBytes);
        await first.getDiff('a.ts');
        expect(sentBytes).toBe(firstBytes);
        current = blob('第二🙂\r\n');
        // The publisher can be offline or its watch expired; unchanged hints are not proof.
        const next = new CodeCollabSessionFileProvider(options);
        const refreshed = await next.getAllChangesDiff();
        expect(refreshed).toMatchObject({
          status: 'ready',
          entries: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'blocked.ts' }, { path: 'link' }],
        });
        expect(manifestRequests).toEqual([undefined, 'a.ts', undefined]);
        const changed = await next.getDiff('a.ts');
        expect(changed).toMatchObject({ status: 'ready', newSnapshot: { text: '第二🙂\r\n' } });
        expect(sentBytes).toBe(firstBytes + current.rawBytes);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('persists ordinary remote blobs within a byte bound, while protected reads stay in memory', async () => {
      const factory = new IDBFactory();
      vi.stubGlobal('indexedDB', factory);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const first = new DiffBlobCache();
        const bytes = new Uint8Array(10 * 1024 * 1024).fill(17);
        for (let i = 0; i < 7; i++) {
          vi.setSystemTime(i + 1);
          await first.put('ordinary', `blob-${i}`, bytes, true);
        }
        const reopened = new DiffBlobCache();
        expect(await reopened.get('ordinary', 'blob-0', true)).toBeUndefined();
        const retained = await reopened.get('ordinary', 'blob-1', true);
        expect(retained?.byteLength).toBe(bytes.byteLength);
        expect(retained?.[retained.length - 1]).toBe(17);
        const secret = new Uint8Array([21, 22, 23]);
        await first.put('protected', 'secret', secret, false);
        expect(await first.get('protected', 'secret', false)).toEqual(secret);
        first.clear();
        expect(await first.get('protected', 'secret', false)).toBeUndefined();
        expect(await reopened.get('protected', 'secret', true)).toBeUndefined();
        expect(await reopened.get('another-workspace', 'blob-1', true)).toBeUndefined();
        expect((await factory.databases()).map((row) => row.name)).toEqual([DIFF_BLOB_CACHE_DB]);
        vi.stubGlobal('indexedDB', undefined);
        await first.put('ordinary', 'memory-after-disk-failure', secret, true);
        expect(await first.get('ordinary', 'memory-after-disk-failure', true)).toEqual(secret);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });

    it('rejects corrupt cached content, verifies its replacement, and stops paging after cancellation', async () => {
      vi.stubGlobal('crypto', webcrypto);
      vi.stubGlobal('Blob', NodeBlob);
      try {
        const bytes = Buffer.from('合成🙂content');
        const key =
          `sha256:${createHash('sha256').update(bytes).digest('hex')}` as CodeCollabDiffBlobKey;
        const blob = { key, rawBytes: bytes.length, format: { encoding: 'utf8' as const } };
        const cache = new DiffBlobCache();
        await cache.put('workspace', key, new Uint8Array(bytes.length).fill(1), false);
        let transferred = 0;
        const read = async (_key: string, offset: number) => {
          const chunk = bytes.subarray(offset, offset + 3);
          transferred += chunk.length;
          return {
            offset,
            length: chunk.length,
            totalBytes: bytes.length,
            encoding: 'gzip-base64' as const,
            data: gzipSync(chunk).toString('base64'),
          };
        };
        const request = { blob, scope: 'workspace', persist: false, cache, read };
        expect(await readDiffBlob(request)).toEqual(new Uint8Array(bytes));
        expect(transferred).toBe(bytes.length);
        await readDiffBlob(request);
        expect(transferred).toBe(bytes.length);
        cache.clear();
        transferred = 0;
        const controller = new AbortController();
        await expect(
          readDiffBlob({
            ...request,
            signal: controller.signal,
            read: async (...args) => {
              const page = await read(...args);
              controller.abort();
              return page;
            },
          })
        ).rejects.toThrow();
        expect(transferred).toBe(3);
        expect(await cache.get('workspace', key, false)).toBeUndefined();
        expect(await readDiffBlob(request)).toEqual(new Uint8Array(bytes));
        cache.clear();
        expect(
          await readDiffBlob({
            ...request,
            read: async (...args) => {
              const page = await read(...args);
              cache.clear();
              return page;
            },
          })
        ).toEqual(new Uint8Array(bytes));
        expect(await cache.get('workspace', key, false)).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('opens a partial remote patch without blob traffic and hydrates verified complete files on expansion', async () => {
      vi.stubGlobal('crypto', webcrypto);
      vi.stubGlobal('Blob', NodeBlob);
      try {
        const before =
          Array.from({ length: 100 }, (_, i) => (i === 50 ? 'before' : `line ${i}`)).join('\n') +
          '\n';
        const after = before.replace('before', 'after');
        const data = new Map<CodeCollabDiffBlobKey, Buffer>();
        const blob = (text: string) => {
          const bytes = Buffer.from(text);
          const key =
            `sha256:${createHash('sha256').update(bytes).digest('hex')}` as CodeCollabDiffBlobKey;
          data.set(key, bytes);
          return { key, rawBytes: bytes.length, format: { encoding: 'utf8' as const } };
        };
        const entry: CodeCollabDiffManifestEntry = {
          path: 'a.ts',
          status: 'ok',
          base: blob(before),
          head: blob(after),
          hunks: '--- a.ts\n+++ a.ts\n@@ -50,3 +50,3 @@\n line 49\n-before\n+after\n line 51\n',
        };
        let sentBytes = 0;
        const provider = new CodeCollabSessionFileProvider({
          runtime: createRuntime({
            diffBlobTransportOptions: async () => ({
              supported: true,
              scope: 'workspace',
              persist: false,
            }),
            openDiffManifest: async () => ({ status: 'ok', entries: [entry], nextCursor: null }),
            readDiffBlob: async (key, offset) => {
              const bytes = data.get(key);
              if (!bytes) throw new Error('Unknown blob.');
              const chunk = bytes.subarray(offset);
              sentBytes += chunk.length;
              return {
                offset,
                length: chunk.length,
                totalBytes: bytes.length,
                encoding: 'gzip-base64',
                data: gzipSync(chunk).toString('base64'),
              };
            },
          }),
        });
        const partial = await provider.getDiff('a.ts');
        expect(partial.status).toBe('ready-parsed');
        if (partial.status !== 'ready-parsed' || !partial.loadDiffFiles)
          throw new Error('Expected a partial diff.');
        expect(partial.fileDiff.isPartial).toBe(true);
        expect(sentBytes).toBe(0);
        const loaded = await partial.loadDiffFiles(partial.fileDiff);
        expect(loaded.oldFile?.contents).toBe(before);
        expect(loaded.newFile.contents).toBe(after);
        expect(sentBytes).toBe(Buffer.byteLength(before) + Buffer.byteLength(after));
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('CodeCollabSessionFileProvider v2', () => {
    it('marks an external preview readonly so the editor cannot offer an impossible save', async () => {
      // Preview serves temp/scratch roots; `save-text` refuses everything outside the
      // workspace. Without this, an unindexed /tmp file resolves to a writable entry
      // and the user loses the edit at save time.
      const runtime = createRuntime({
        previewFile: vi.fn(async () => ({
          ...previewOk('scratch\n', DIGEST_1, '/tmp/scratch/plan.md'),
          external: true,
        })),
      });
      const provider = new CodeCollabSessionFileProvider({
        runtime,
        role: 'write',
        fileTree: {},
      });

      const opened = await provider.openFile('/tmp/scratch/plan.md');
      expect(opened).toMatchObject({
        status: 'ready',
        entry: { kind: 'text', readonly: true },
      });

      // An in-workspace text file keeps its index-derived editability.
      const inWorkspace = new CodeCollabSessionFileProvider({
        runtime: createRuntime(),
        role: 'write',
        fileTree: { 'src/app.ts': true },
      });
      await expect(inWorkspace.openFile('src/app.ts')).resolves.toMatchObject({
        entry: { readonly: false },
      });
    });

    it('preserves opened text base digest across provider rebuilds with shared text state', async () => {
      const textState = createCodeCollabSessionFileProviderTextState();
      const saveText = vi
        .fn<CodeCollabSessionFileProviderRuntime['saveText']>()
        .mockResolvedValueOnce({
          status: 'ok',
          path: 'src/app.ts',
          digest: DIGEST_2,
          rawBytes: 5,
        } satisfies CodeCollabV2SaveTextResponse);
      const firstRuntime = createRuntime();
      const secondRuntime = createRuntime({ saveText });
      const firstProvider = new CodeCollabSessionFileProvider({
        runtime: firstRuntime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
        textState,
      });
      const secondProvider = new CodeCollabSessionFileProvider({
        runtime: secondRuntime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
        textState,
      });

      await firstProvider.openFile('src/app.ts');
      await secondProvider.saveText('src/app.ts', 'mine\n');

      expect(secondRuntime.previewFile).not.toHaveBeenCalled();
      expect(saveText).toHaveBeenCalledWith(
        'src/app.ts',
        DIGEST_1,
        { encoding: 'plain', text: 'mine\n', rawBytes: 5 },
        { encoding: 'utf8', eol: 'lf' }
      );
    });

    it('checks remote text changes without replacing the cached save base digest', async () => {
      const textState = createCodeCollabSessionFileProviderTextState();
      const saveText = vi
        .fn<CodeCollabSessionFileProviderRuntime['saveText']>()
        .mockResolvedValueOnce({
          status: 'ok',
          path: 'src/app.ts',
          digest: `sha256:${'3'.repeat(64)}` as CodeCollabV2FileDigest,
          rawBytes: 5,
        } satisfies CodeCollabV2SaveTextResponse);
      const runtime = createRuntime({
        refreshText: vi.fn(async () => textResult('updated', 'disk\n', DIGEST_2)),
        saveText,
      });
      const provider = new CodeCollabSessionFileProvider({
        runtime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
        textState,
      });

      await provider.openFile('src/app.ts');
      await expect(provider.checkTextChanged('src/app.ts')).resolves.toMatchObject({
        status: 'changed',
        path: 'src/app.ts',
        digest: DIGEST_2,
      });
      await provider.saveText('src/app.ts', 'mine\n');

      expect(saveText).toHaveBeenCalledWith(
        'src/app.ts',
        DIGEST_1,
        { encoding: 'plain', text: 'mine\n', rawBytes: 5 },
        { encoding: 'utf8', eol: 'lf' }
      );
    });

    it('keeps user text on save conflict and can discard to disk text', async () => {
      const runtime = createRuntime({
        saveText: vi.fn(async () => ({
          status: 'conflict',
          reason: 'digest_mismatch',
          path: 'src/app.ts',
          baseDigest: DIGEST_1,
          diskDigest: DIGEST_2,
          diskText: {
            encoding: 'plain',
            text: 'disk\n',
            rawBytes: 5,
          },
        })),
      });
      const provider = new CodeCollabSessionFileProvider({
        runtime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
      });
      const emitted: string[] = [];
      provider.subscribeText('src/app.ts', (text) => emitted.push(text));

      await provider.openFile('src/app.ts');
      let conflictId: string | undefined;
      try {
        await provider.saveText('src/app.ts', 'mine\n');
      } catch (error) {
        expect(error).toBeInstanceOf(SaveTextConflictError);
        conflictId = (error as SaveTextConflictError).conflictId;
      }

      expect(conflictId).toBeTruthy();
      expect(emitted).toEqual([]);
      await provider.resolveSaveConflict('src/app.ts', {
        conflictId: conflictId!,
        resolution: 'discard',
      });
      expect(emitted).toEqual(['disk\n']);
    });

    it('loads conflict markers without writing until the user saves the resolved text', async () => {
      const saveText = vi
        .fn<CodeCollabSessionFileProviderRuntime['saveText']>()
        .mockResolvedValueOnce({
          status: 'conflict',
          reason: 'digest_mismatch',
          path: 'src/app.ts',
          baseDigest: DIGEST_1,
          diskDigest: DIGEST_2,
          diskText: {
            encoding: 'plain',
            text: 'disk\n',
            rawBytes: 5,
          },
        } satisfies CodeCollabV2SaveTextResponse)
        .mockResolvedValueOnce({
          status: 'ok',
          path: 'src/app.ts',
          digest: `sha256:${'3'.repeat(64)}` as CodeCollabV2FileDigest,
          rawBytes: 9,
        } satisfies CodeCollabV2SaveTextResponse);
      const runtime = createRuntime({ saveText });
      const provider = new CodeCollabSessionFileProvider({
        runtime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
      });
      const emitted: string[] = [];
      provider.subscribeText('src/app.ts', (text) => emitted.push(text));

      await provider.openFile('src/app.ts');
      let conflictId: string | undefined;
      try {
        await provider.saveText('src/app.ts', 'mine\n');
      } catch (error) {
        expect(error).toBeInstanceOf(SaveTextConflictError);
        conflictId = (error as SaveTextConflictError).conflictId;
      }

      await provider.resolveSaveConflict('src/app.ts', {
        conflictId: conflictId!,
        resolution: 'load_with_conflicts',
      });

      expect(saveText).toHaveBeenCalledTimes(1);
      expect(emitted).toEqual([
        ['<<<<<<< disk', 'disk', '=======', 'mine', '>>>>>>> local edits', ''].join('\n'),
      ]);

      await provider.saveText('src/app.ts', 'resolved\n');
      expect(saveText).toHaveBeenLastCalledWith(
        'src/app.ts',
        DIGEST_2,
        { encoding: 'plain', text: 'resolved\n', rawBytes: 9 },
        { encoding: 'utf8', eol: 'lf' }
      );
    });

    it('keeps both spellings of a resolved open current across a save', async () => {
      // The machine resolves `Readme.md` to `README.md`. The viewer tab keeps the
      // requested spelling while `entry.fileId` carries the machine's, so the
      // save arrives under one key and the next change-check under the other.
      // Both must see the post-save digest, or the pre-check reports our own
      // save as an external change.
      const savedDigest = `sha256:${'3'.repeat(64)}` as CodeCollabV2FileDigest;
      const refreshText = vi.fn<CodeCollabSessionFileProviderRuntime['refreshText']>(
        async (_path: string, digest: string) =>
          digest === savedDigest
            ? { status: 'up_to_date', path: 'README.md', digest: savedDigest }
            : (textResult('updated', 'stale\n', DIGEST_2, 'README.md') as Extract<
                CodeCollabV2RefreshTextResponse,
                { status: 'updated' }
              >)
      );
      const runtime = createRuntime({
        previewFile: vi.fn(async () => previewOk('one\n', DIGEST_1, 'README.md')),
        refreshText,
        saveText: vi.fn(async () => ({
          status: 'ok',
          path: 'README.md',
          digest: savedDigest,
          rawBytes: 5,
        })),
      });
      const provider = new CodeCollabSessionFileProvider({ runtime, role: 'write', fileTree: {} });

      const opened = await provider.openFile('Readme.md');
      expect(opened).toMatchObject({ status: 'ready', entry: { fileId: 'README.md' } });

      await expect(provider.saveText('README.md', 'mine\n')).resolves.toMatchObject({
        status: 'ready',
      });

      // The requested spelling still answers the change-check with the NEW digest.
      await expect(provider.checkTextChanged('Readme.md')).resolves.toMatchObject({
        status: 'up_to_date',
        digest: savedDigest,
      });
      expect(refreshText).toHaveBeenLastCalledWith('Readme.md', savedDigest);
    });
  });

  describe('local resource snapshots', () => {
    it('makes paged files readonly and removes any previously editable snapshot', async () => {
      let large = false;
      const runtime = createRuntime({
        previewFile: async () =>
          large
            ? {
                status: 'resource',
                kind: 'text',
                path: 'src/app.ts',
                external: false,
                sizeBytes: 3 * 1024 ** 3,
                url: 'lody-resource://file/synthetic',
              }
            : previewOk('small', DIGEST_1),
      });
      const provider = new CodeCollabSessionFileProvider({
        runtime,
        role: 'write',
        fileTree: { 'src/app.ts': true },
      });
      expect((await provider.openFile('src/app.ts')).status).toBe('ready');
      large = true;
      const opened = await provider.openFile('src/app.ts');
      expect(opened).toMatchObject({
        status: 'ready',
        entry: { readonly: true },
        snapshot: { kind: 'paged-text' },
      });
      expect(await provider.saveText('src/app.ts', 'partial page')).toMatchObject({
        status: 'unavailable',
      });
    });
  });
});

describe('session-file-provider-open-result', () => {
  const readyCodeCollabProvider = {
    kind: 'code-collab',
    ready: true,
    sourceState: 'live-collaborative',
  } satisfies SessionFileProviderState;

  describe('normalizePinnedProviderOpenResult', () => {
    it('maps a pinned code-collab fileId miss into a deleted file state', () => {
      expect(
        normalizePinnedProviderOpenResult(
          {
            status: 'unavailable',
            reason: 'metadata-only',
            message: 'File is not indexed by Code Collab metadata',
          },
          {
            fileId: 't:old-file',
            path: 'src/old.ts',
            providerState: readyCodeCollabProvider,
          }
        )
      ).toEqual({
        status: 'unavailable',
        entry: {
          fileId: 't:old-file',
          path: 'src/old.ts',
          kind: 'deleted',
          sourceState: 'degraded',
          readonly: true,
          unavailableReason: 'deleted',
        },
        reason: 'deleted',
        message: 'File was deleted from the collaborative workspace.',
      });
    });

    it('leaves plain path misses and unavailable providers unchanged', () => {
      const pathMiss = {
        status: 'unavailable',
        reason: 'metadata-only',
      } satisfies SessionFileOpenResult;
      expect(
        normalizePinnedProviderOpenResult(pathMiss, {
          path: 'src/missing.ts',
          providerState: readyCodeCollabProvider,
        })
      ).toBe(pathMiss);

      const unavailableProviderMiss = {
        status: 'unavailable',
        reason: 'metadata-only',
        message: 'Conversation files are unavailable',
      } satisfies SessionFileOpenResult;
      expect(
        normalizePinnedProviderOpenResult(unavailableProviderMiss, {
          fileId: 't:old-file',
          path: 'src/old.ts',
          providerState: {
            kind: 'none',
            ready: false,
            sourceState: 'degraded',
            message: 'Conversation files are unavailable',
          },
        })
      ).toBe(unavailableProviderMiss);
    });

    it('follows provider renames when the pinned fileId is preserved', () => {
      expect(
        refreshPinnedProviderFileViewerTab(
          {
            id: 'file:t:old-file',
            type: 'file',
            filePath: 'src/old.ts',
            fileId: 't:old-file',
            label: 'old.ts',
            startLine: 3,
          },
          {
            fileId: 't:old-file',
            path: 'src/new.ts',
            kind: 'text',
            sourceState: 'live-collaborative',
          }
        )
      ).toEqual({
        id: 'file:t:old-file',
        type: 'file',
        filePath: 'src/new.ts',
        fileId: 't:old-file',
        label: 'new.ts',
        startLine: 3,
      });
    });
  });
});

describe('session-file-provider-symlink', () => {
  const files = [
    {
      fileId: 't:target',
      path: 'src/target.ts',
      kind: 'text',
      sourceState: 'live-collaborative',
    },
    {
      path: 'src/link.ts',
      kind: 'symlink',
      sourceState: 'degraded',
      readonly: true,
      linkTarget: './target.ts',
      unavailableReason: 'metadata-only',
    },
    {
      path: 'src/dangling.ts',
      kind: 'symlink',
      sourceState: 'degraded',
      readonly: true,
      linkTarget: './missing.ts',
      unavailableReason: 'metadata-only',
    },
    {
      path: 'src/external.ts',
      kind: 'symlink',
      sourceState: 'degraded',
      readonly: true,
      linkTarget: '../../outside.ts',
      unavailableReason: 'metadata-only',
    },
    {
      path: 'src/cycle-a.ts',
      kind: 'symlink',
      sourceState: 'degraded',
      readonly: true,
      linkTarget: './cycle-b.ts',
      unavailableReason: 'metadata-only',
    },
    {
      path: 'src/cycle-b.ts',
      kind: 'symlink',
      sourceState: 'degraded',
      readonly: true,
      linkTarget: './cycle-a.ts',
      unavailableReason: 'metadata-only',
    },
  ] satisfies readonly SessionFileProviderEntry[];

  describe('session file provider symlink open path resolution', () => {
    it('redirects symlink paths produced by shared file entry points', async () => {
      const provider = createFakeSessionFileProvider({ files });
      const providerEntries = await provider.listFiles();
      const fileTree = buildFileTreeFromSessionFileProviderEntries(providerEntries);
      const srcNode = fileTree.find((entry) => entry.path === 'src');
      const fileTreePath =
        srcNode?.type === 'directory'
          ? srcNode.children?.find((entry) => entry.path === 'src/link.ts')?.path
          : undefined;
      const quickOpenPath = (
        await loadSessionFileQuickOpenItems({
          provider,
          query: 'link',
        })
      )[0]?.path;
      const mentionPath = buildMentionFilePathsEntryFromProviderEntries(providerEntries).paths.find(
        (path) => path === 'src/link.ts'
      );

      const entryPointPaths = [
        { path: fileTreePath, source: 'fileTree' },
        { path: mentionPath, source: 'mention' },
        { path: quickOpenPath, source: 'quickOpen' },
        { path: 'src/link.ts', source: 'urlState' },
      ];

      expect(
        Object.fromEntries(entryPointPaths.map((entry) => [entry.source, entry.path]))
      ).toEqual({
        fileTree: 'src/link.ts',
        mention: 'src/link.ts',
        quickOpen: 'src/link.ts',
        urlState: 'src/link.ts',
      });

      for (const { path } of entryPointPaths) {
        if (!path) {
          throw new Error('Expected shared entry point to expose a symlink path');
        }
        await expect(resolveSessionFileProviderOpenPath(provider, path)).resolves.toEqual({
          path: 'src/target.ts',
          redirected: true,
          from: 'src/link.ts',
          fileId: 't:target',
        });
      }
    });

    it('keeps unresolved symlinks on their metadata entry', async () => {
      const provider = createFakeSessionFileProvider({ files });

      await expect(
        resolveSessionFileProviderOpenPath(provider, 'src/dangling.ts')
      ).resolves.toEqual({
        path: 'src/dangling.ts',
        redirected: false,
        reason: 'dangling',
      });
      await expect(
        resolveSessionFileProviderOpenPath(provider, 'src/external.ts')
      ).resolves.toEqual({
        path: 'src/external.ts',
        redirected: false,
        reason: 'external',
      });
    });

    it('keeps cyclic symlinks on their metadata entry', async () => {
      const provider = createFakeSessionFileProvider({ files });

      await expect(resolveSessionFileProviderOpenPath(provider, 'src/cycle-a.ts')).resolves.toEqual(
        {
          path: 'src/cycle-a.ts',
          redirected: false,
          reason: 'cycle',
        }
      );
    });
  });
});

describe('session-file-quick-open', () => {
  describe('session file quick open helpers', () => {
    it('uses provider search results instead of fallback paths when a provider is ready', async () => {
      const provider = createFakeSessionFileProvider({
        files: [
          {
            fileId: 'provider-file',
            path: 'src/provider-only.ts',
            kind: 'text',
            sourceState: 'live-collaborative',
          },
        ],
      });
      const searchFiles = vi.spyOn(provider, 'searchFiles');

      await expect(
        loadSessionFileQuickOpenItems({
          provider,
          fallbackPaths: ['src/fallback-only.ts'],
          query: '',
        })
      ).resolves.toEqual([{ fileId: 'provider-file', path: 'src/provider-only.ts' }]);

      expect(searchFiles).toHaveBeenCalledWith('');
    });

    it('surfaces an unavailable provider message instead of falling back silently', async () => {
      const provider = createSessionFileProviderFromSource({
        kind: 'none',
        message: 'Host start failed.',
      });

      await expect(
        loadSessionFileQuickOpenItems({
          provider,
          fallbackPaths: ['src/fallback-only.ts'],
          query: '',
        })
      ).rejects.toThrow('Host start failed.');
    });
  });
});

describe('code-collab-live-text-update', () => {
  describe('code collab live text update decisions', () => {
    it('ignores a stale live update that matches a recent local edit', () => {
      expect(
        decideCodeCollabLiveTextUpdate({
          incomingText: 'local text that already went out',
          currentEditorText: 'newer local text',
          isRecentLocalEcho: true,
        })
      ).toEqual({ kind: 'ignore-local-echo', text: 'local text that already went out' });
    });

    it('applies a real external update as provider-authoritative text', () => {
      expect(
        decideCodeCollabLiveTextUpdate({
          incomingText: 'remote text',
          currentEditorText: 'local dirty text',
          isRecentLocalEcho: false,
        })
      ).toEqual({ kind: 'external', text: 'remote text' });
    });
  });
});

describe('local-project-rpc-file-provider', () => {
  function createTransport(
    overrides: Partial<LocalProjectFileTransport> = {}
  ): LocalProjectFileTransport {
    return {
      listDir: vi.fn(async () => ({ entries: [], truncated: false })),
      listFiles: vi.fn(async () => ({ paths: [], truncated: false })),
      readFile: vi.fn(async () => null),
      ...overrides,
    };
  }

  function deferred<T>() {
    let resolve: ((value: T) => void) | undefined;
    const promise = new Promise<T>((resolvePromise) => {
      resolve = resolvePromise;
    });
    if (!resolve) {
      throw new Error('Failed to create deferred promise.');
    }
    return { promise, resolve };
  }

  describe('LocalProjectRpcFileProvider', () => {
    it('emits after lazy directory load failures without degrading the root provider', async () => {
      const transport = createTransport({
        listDir: vi.fn(async ({ relativePath }) => {
          if (!relativePath) {
            return { entries: [{ name: 'src', type: 'directory' }], truncated: false };
          }
          throw new Error('directory denied');
        }),
      });
      const provider = new LocalProjectRpcFileProvider({ transport });

      await provider.listFiles();
      const subscriber = vi.fn();
      provider.subscribeFiles(subscriber);

      await expect(provider.initializeDirectory('src')).rejects.toThrow('directory denied');

      expect(subscriber).toHaveBeenCalledTimes(1);
      expect(provider.getState()).toMatchObject({
        ready: true,
        sourceState: 'live-readonly',
      });
    });
  });

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

  function toBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  describe('LocalProjectRpcFileProvider.openFile (images)', () => {
    it('omits bytes for a truncated (too-large) image so callers can show a notice', async () => {
      const provider = new LocalProjectRpcFileProvider({
        transport: createTransport({
          readFile: vi.fn(async ({ relativePath }) => ({
            path: relativePath,
            content: toBase64(pngBytes),
            truncated: true,
            encoding: 'base64' as const,
          })),
        }),
      });

      const result = await provider.openFile('assets/huge.png');
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') return;
      expect(result.snapshot.kind).toBe('binary');
      if (result.snapshot.kind !== 'binary') return;
      expect(result.snapshot.bytes).toBeUndefined();
    });

    it('retains truncated text through the provider and viewer conversion', async () => {
      const provider = new LocalProjectRpcFileProvider({
        transport: createTransport({
          readFile: async () => ({
            path: 'large.html',
            content: '<h1>Partial',
            truncated: true,
            encoding: 'utf8',
          }),
        }),
      });
      const result = await provider.openFile('large.html');
      expect(result).toMatchObject({
        status: 'ready',
        snapshot: { kind: 'text', text: '<h1>Partial', truncated: true },
      });
      expect(sessionFileOpenResultToContentLoadResult(result)).toEqual({
        status: 'ready',
        snapshot: { kind: 'text', text: '<h1>Partial', truncated: true },
      });
    });
  });
});

describe('code-collab on-demand query primitives and provider invariants', () => {
  it('prunes deleted Flock paths from cached on-demand directories and surfaces explicit timeout errors', async () => {
    let listDirMode: 'ok' | 'timeout' = 'ok';
    let searchMode: 'ok' | 'timeout' = 'ok';
    let initDirectoryCalled = false;
    const provider = new CodeCollabSessionFileProvider({
      files: [
        {
          entryType: 'file',
          fileId: 'src/keep.ts',
          path: 'src/keep.ts',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
        {
          entryType: 'file',
          fileId: 'src/remove.ts',
          path: 'src/remove.ts',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
      ],
      runtime: {
        sessionId: 'session-on-demand-unit' as SessionId,
        previewFile: async () => null,
        openText: async () => null,
        refreshText: async () => null,
        saveText: async () => null,
        openCurrentDiff: async () => null,
        openAllChangesDiff: async () => null,
        openTurnDiff: async () => null,
        initDirectory: async () => {
          initDirectoryCalled = true;
          return { status: 'ok' as const };
        },
        onDemandQueries: {
          searchFiles: async () =>
            searchMode === 'timeout'
              ? null
              : { status: 'ok' as const, paths: ['src/keep.ts'], truncated: false },
          listDir: async () =>
            listDirMode === 'timeout'
              ? null
              : {
                  status: 'ok' as const,
                  path: 'src',
                  entries: [
                    { name: 'keep.ts', kind: 'file' as const },
                    { name: 'remove.ts', kind: 'file' as const },
                  ],
                  truncated: false,
                },
          checkPaths: async () => ({ status: 'ok' as const, existing: [] }),
        },
        lspDefinition: async () => null,
        lspReferences: async () => null,
      },
    });

    await provider.initializeDirectory('src');
    // Removing src/remove.ts from the authoritative Flock snapshot must prune it from cached on-demand dirs.
    provider.updateSnapshot({
      files: [
        {
          entryType: 'file',
          fileId: 'src/keep.ts',
          path: 'src/keep.ts',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
      ],
      allChanges: {},
    });
    expect((await provider.listFiles()).map((entry) => entry.path)).toEqual(['src/keep.ts']);

    // Timeouts on on-demand search or directory listing must reject explicitly so callers can retry
    // instead of silently caching empty results or falling through to Flock-only initDirectory.
    searchMode = 'timeout';
    await expect(provider.searchFiles('keep')).rejects.toThrow(/timed out/i);
    listDirMode = 'timeout';
    await expect(provider.initializeDirectory('src')).rejects.toThrow(/timed out/i);
    expect(initDirectoryCalled).toBe(false);
  });

  it('chunks multi-root checkPaths past maxCheckPaths and isolates single-root failures in search and checkPaths', async () => {
    const mounts = [{ rootId: 'member:docs', mountPath: 'docs', access: 'additional' as const }];
    const chunkSizes: number[] = [];
    const manyPaths = Array.from(
      { length: CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths + 12 },
      (_, index) => `src/f-${index}.ts`
    );
    manyPaths.push('docs/guide.md');

    const checkResult = await checkMultiRootSessionPaths({
      paths: manyPaths,
      mounts,
      checkRoot: async (rootId, requestPaths) => {
        chunkSizes.push(requestPaths.length);
        if (rootId === 'member:docs') {
          return { status: 'ok', existing: ['guide.md'] };
        }
        if (requestPaths.includes('src/f-0.ts')) {
          throw new Error('transient primary chunk failure');
        }
        return { status: 'ok', existing: ['src/f-130.ts'] };
      },
    });
    expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(
      CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths
    );
    expect(checkResult.existing).toEqual(expect.arrayContaining(['src/f-130.ts', 'docs/guide.md']));
    // Failed primary chunk paths must NOT be marked missing.
    expect(checkResult.checkedMissing).not.toContain('src/f-0.ts');
    expect(checkResult.checkedMissing).toContain('src/f-131.ts');

    // Multi-root search keeps healthy mount results even when primary root rejects.
    const partialSearch = await searchMultiRootSessionFiles({
      query: 'guide',
      limit: 10,
      mounts,
      searchRoot: async (rootId) => {
        if (rootId === undefined) throw new Error('primary timeout');
        return { status: 'ok', paths: ['guide.md'], truncated: false };
      },
    });
    expect(partialSearch).toEqual({
      status: 'ok',
      paths: ['docs/guide.md'],
      truncated: true,
    });

    // Fuzzy ranking ranks exact basename in extra mount ahead of primary substring hits,
    // and empty queries round-robin fairly across roots.
    expect(
      mergeMultiRootSearchResults(
        [
          [
            { displayPath: 'a/guide-helper.ts', relativePath: 'a/guide-helper.ts' },
            { displayPath: 'b/guide-util.ts', relativePath: 'b/guide-util.ts' },
          ],
          [{ displayPath: 'docs/guide.md', relativePath: 'guide.md' }],
        ],
        'guide.md',
        2
      )[0]
    ).toBe('docs/guide.md');
    expect(
      mergeMultiRootSearchResults(
        [
          [
            { displayPath: 'a.ts', relativePath: 'a.ts' },
            { displayPath: 'b.ts', relativePath: 'b.ts' },
          ],
          [
            { displayPath: 'docs/x.md', relativePath: 'x.md' },
            { displayPath: 'docs/y.md', relativePath: 'y.md' },
          ],
        ],
        '',
        3
      )
    ).toEqual(['a.ts', 'docs/x.md', 'b.ts']);
  });

  it('batches file-link checks, retries transient timeouts, enforces negative TTL, and recovers across visibility toggles', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    try {
      let canCheck = true;
      let attempt = 0;
      const confirmed: string[] = [];
      let fallbackCount = 0;
      const controller = createFileLinkPathCheckController({
        canCheckOnDemand: () => canCheck,
        now: () => nowMs,
        checkPaths: async (paths) => {
          attempt += 1;
          if (attempt === 1) {
            // Transient timeout: neither existing nor checkedMissing.
            return { existing: [], checkedMissing: [] };
          }
          if (attempt === 2) {
            return { existing: [], checkedMissing: [...paths] };
          }
          return { existing: [...paths], checkedMissing: [] };
        },
        onConfirmed: (paths) => confirmed.push(...paths),
        onRequireLegacyFallback: () => {
          fallbackCount += 1;
        },
      });

      // Visibility toggling off before the batch timer fires must not strand the path in pending.
      controller.observe('src/later.ts');
      canCheck = false;
      await vi.advanceTimersByTimeAsync(20);
      expect(attempt).toBe(0);

      canCheck = true;
      controller.scheduleUnchecked();
      await vi.advanceTimersByTimeAsync(20);
      expect(attempt).toBe(1);
      expect(confirmed).toEqual([]);

      // Transient failure stays retryable immediately without waiting for negative TTL.
      controller.scheduleUnchecked();
      await vi.advanceTimersByTimeAsync(20);
      expect(attempt).toBe(2);
      expect(confirmed).toEqual([]);

      // Confirmed missing path honors the 10s negative TTL.
      nowMs += 5_000;
      controller.scheduleUnchecked();
      await vi.advanceTimersByTimeAsync(20);
      expect(attempt).toBe(2);

      // Once negative TTL expires, the next check confirms the newly created file.
      nowMs += 6_000;
      controller.scheduleUnchecked();
      await vi.advanceTimersByTimeAsync(20);
      expect(attempt).toBe(3);
      expect(confirmed).toEqual(['src/later.ts']);
      expect(fallbackCount).toBe(0);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pipelines multi-page readDiffBlob reads, recovers from clamped pages, and binds verified memory hits to blob key', async () => {
    const pageBytes = CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes;
    const raw = new Uint8Array(pageBytes * 2 + 123);
    for (let index = 0; index < raw.length; index += 1) {
      raw[index] = (index * 31) & 0xff;
    }
    const sha256Hex = createHash('sha256').update(raw).digest('hex');
    const key = `sha256:${sha256Hex}` as CodeCollabDiffBlobKey;
    const cache = new DiffBlobCache();
    const requestedOffsets: number[] = [];

    // Page 0 returns full pageBytes; page 1 is clamped by remote transport to half pageBytes,
    // exercising parallel pipelining + clampedFallbackOffset tail recovery.
    const bytes = await readDiffBlob({
      blob: { key, rawBytes: raw.length },
      scope: 'test-scope',
      persist: false,
      cache,
      read: async (_key, offset, length) => {
        requestedOffsets.push(offset);
        const clampedLength =
          offset === pageBytes ? Math.floor(pageBytes / 2) : Math.min(length, raw.length - offset);
        const slice = raw.subarray(offset, offset + clampedLength);
        return {
          key,
          offset,
          length: slice.length,
          totalBytes: raw.length,
          encoding: 'gzip-base64' as const,
          data: gzipSync(slice).toString('base64'),
        };
      },
    });
    expect(Buffer.compare(bytes, raw)).toBe(0);
    // Clamped page 1 caused tail recovery at pageBytes + floor(pageBytes / 2).
    expect(requestedOffsets).toContain(pageBytes + Math.floor(pageBytes / 2));

    // Re-inserting the same verified Uint8Array under a different key must NOT bypass SHA-256 verification.
    const wrongKey = `sha256:${'f'.repeat(64)}` as CodeCollabDiffBlobKey;
    await cache.put('test-scope', wrongKey, bytes, false);
    let readCalledForWrongKey = false;
    await expect(
      readDiffBlob({
        blob: { key: wrongKey, rawBytes: raw.length },
        scope: 'test-scope',
        persist: false,
        cache,
        read: async () => {
          readCalledForWrongKey = true;
          return null;
        },
      })
    ).rejects.toThrow(/timed out/i);
    expect(readCalledForWrongKey).toBe(true);
  });
});
