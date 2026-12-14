import { filePreviewV3Error } from '@lody/shared';
import type {
  CodeCollabV2FileDigest,
  CodeCollabV2RefreshTextResponse,
  CodeCollabV2SaveTextResponse,
  FilePreviewV3Ok,
  SessionId,
} from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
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
import {
  createCodeCollabRuntime,
  previewOk,
  TEST_DIGEST_1,
  TEST_DIGEST_2,
  TEST_SESSION_ID,
  textResult,
} from './code-collab-test-helpers';

describe('code-collab-session-file-provider-v2', () => {
  const SESSION_ID: SessionId = TEST_SESSION_ID;
  const DIGEST_1 = TEST_DIGEST_1;
  const DIGEST_2 = TEST_DIGEST_2;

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

  const createRuntime = createCodeCollabRuntime;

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
        refreshText: vi.fn<CodeCollabSessionFileProviderRuntime['refreshText']>(async () =>
          textResult('updated', 'disk\n', DIGEST_2)
        ),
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
        saveText: vi.fn<CodeCollabSessionFileProviderRuntime['saveText']>(async () => ({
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
        saveText: vi.fn<CodeCollabSessionFileProviderRuntime['saveText']>(async () => ({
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

  it('only loads supported large files on demand and invalidates every old text spelling', async () => {
    const path = 'Mix.mp3';
    let replaced = false;
    const runtime = createRuntime({
      previewFile: async (requested) =>
        replaced
          ? filePreviewV3Error('too_large', {
              path: requested,
              sizeBytes: 26 * 1024 * 1024,
            })
          : previewOk('old', DIGEST_1, path),
      readFileChunk: async (file) => ({
        status: 'ok',
        path: file,
        revision: 'a'.repeat(64),
        offset: 0,
        sizeBytes: 3,
        data: 'SUQz',
      }),
    });
    const provider = new CodeCollabSessionFileProvider({ runtime, role: 'write', fileTree: {} });
    await provider.openFile('mix.mp3');
    replaced = true;
    const preview = { previewSignal: new AbortController().signal };
    expect((await provider.openFile(path)).status).toBe('unavailable');
    for (const file of ['big.docx', 'big.txt', 'unknown.bin']) {
      expect((await provider.openFile(file, preview)).status).toBe('unavailable');
    }
    expect(await provider.openFile(path, preview)).toMatchObject({
      status: 'ready',
      entry: { kind: 'binary', readonly: true, sizeBytes: 3 },
      snapshot: { kind: 'binary', bytes: Uint8Array.of(73, 68, 51) },
    });
    for (const spelling of [path, 'mix.mp3']) {
      expect(await provider.checkTextChanged(spelling)).toMatchObject({ reason: 'not_open' });
    }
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
      listDir: vi.fn<LocalProjectFileTransport['listDir']>(async () => ({
        entries: [],
        truncated: false,
      })),
      listFiles: vi.fn<LocalProjectFileTransport['listFiles']>(async () => ({
        paths: [],
        truncated: false,
      })),
      searchFiles: vi.fn<LocalProjectFileTransport['searchFiles']>(async () => ({
        paths: [],
        truncated: false,
      })),
      readFile: vi.fn<LocalProjectFileTransport['readFile']>(async () => null),
      ...overrides,
    };
  }

  describe('LocalProjectRpcFileProvider', () => {
    it('emits after lazy directory load failures without degrading the root provider', async () => {
      const transport = createTransport({
        listDir: vi.fn<LocalProjectFileTransport['listDir']>(async ({ relativePath }) => {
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
