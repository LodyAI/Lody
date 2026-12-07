import { createHash, webcrypto } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { hydratePartialDiff } from '@pierre/diffs';
import {
  CODE_COLLAB_DIFF_BLOB_LIMITS,
  type CodeCollabDiffBlobKey,
  type CodeCollabDiffManifestEntry,
  type CodeCollabOpenDiffManifestResponse,
} from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
import { DiffBlobCache, DIFF_BLOB_CACHE_DB } from '../src/lib/diff-blob-cache';
import { readDiffBlob } from '../src/lib/diff-blob-client';
import {
  CodeCollabSessionFileProvider,
  createCodeCollabSessionFileProviderTextState,
} from '../src/lib/code-collab-session-file-provider';
import { createCodeCollabRuntime, TEST_DIGEST_1, TEST_DIGEST_2 } from './code-collab-test-helpers';

describe('Content-addressed diff transport and blob client', () => {
  it.each([false, true])(
    'keeps an unavailable historical turn unavailable with blob transport %s',
    async (supported) => {
      const message = 'Historical contents are unavailable';
      const provider = new CodeCollabSessionFileProvider({
        runtime: createCodeCollabRuntime({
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
      runtime: createCodeCollabRuntime({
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
      runtime: createCodeCollabRuntime({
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
      runtime: createCodeCollabRuntime({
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
                base: { key: TEST_DIGEST_1, rawBytes: 300_000, format: { encoding: 'utf8' } },
                head: { key: TEST_DIGEST_2, rawBytes: 300_000, format: { encoding: 'utf8' } },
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
      runtime: createCodeCollabRuntime({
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
    const oldReply = Promise.withResolvers<CodeCollabOpenDiffManifestResponse>();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let request = 0;
    let mode: 'ready' | 'failed' | 'partial-failure' = 'ready';
    const provider = new CodeCollabSessionFileProvider({
      allChanges: { 'stale-index.ts': { diff: [1, 1] } },
      runtime: createCodeCollabRuntime({
        diffBlobTransportOptions: async () => ({
          supported: true,
          scope: 'synthetic',
          persist: false,
        }),
        openDiffManifest: async (input) => {
          request++;
          if (request === 1) {
            markEntered();
            return await oldReply.promise;
          }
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
    oldReply.resolve({ status: 'ok', entries: [], nextCursor: null });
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
          runtime: createCodeCollabRuntime({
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
        authorized.clear();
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
      const runtime = createCodeCollabRuntime({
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
      const read = async (_key: CodeCollabDiffBlobKey, offset: number, _length: number) => {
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
          read: async (k, offset, length) => {
            const page = await read(k, offset, length);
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
          read: async (k, offset, length) => {
            const page = await read(k, offset, length);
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
        runtime: createCodeCollabRuntime({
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

    const bytes = await readDiffBlob({
      blob: { key, rawBytes: raw.length, format: { encoding: 'utf8' } },
      scope: 'test-scope',
      persist: false,
      cache,
      read: async (_key, offset, length) => {
        requestedOffsets.push(offset);
        const clampedLength =
          offset === pageBytes ? Math.floor(pageBytes / 2) : Math.min(length, raw.length - offset);
        const slice = raw.subarray(offset, offset + clampedLength);
        return {
          offset,
          length: slice.length,
          totalBytes: raw.length,
          encoding: 'gzip-base64' as const,
          data: gzipSync(slice).toString('base64'),
        };
      },
    });
    expect(Buffer.compare(bytes, raw)).toBe(0);
    expect(requestedOffsets).toContain(pageBytes + Math.floor(pageBytes / 2));

    // Re-inserting the same verified Uint8Array under a different key must NOT bypass SHA-256 verification.
    const wrongKey = `sha256:${'f'.repeat(64)}` as CodeCollabDiffBlobKey;
    await cache.put('test-scope', wrongKey, bytes, false);
    let readCalledForWrongKey = false;
    await expect(
      readDiffBlob({
        blob: { key: wrongKey, rawBytes: raw.length, format: { encoding: 'utf8' } },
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
