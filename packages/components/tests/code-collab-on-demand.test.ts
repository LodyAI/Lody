import { CODE_COLLAB_ON_DEMAND_QUERY_LIMITS, type ProjectMemberId } from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  checkMultiRootSessionPaths,
  createFileLinkPathCheckController,
  mergeMultiRootSearchResults,
  searchMultiRootSessionFiles,
} from '../src/lib/code-collab-on-demand';
import { CodeCollabSessionFileProvider } from '../src/lib/code-collab-session-file-provider';
import type { SessionFileRootMounts } from '../src/lib/session-file-root-mounts';
import { createCodeCollabRuntime } from './code-collab-test-helpers';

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
      runtime: createCodeCollabRuntime({
        initDirectory: async () => {
          initDirectoryCalled = true;
          return { status: 'ok' };
        },
        onDemandQueries: {
          searchFiles: async () =>
            searchMode === 'timeout'
              ? null
              : { status: 'ok', paths: ['src/keep.ts'], truncated: false },
          listDir: async () =>
            listDirMode === 'timeout'
              ? null
              : {
                  status: 'ok',
                  path: 'src',
                  entries: [
                    { name: 'keep.ts', kind: 'file' },
                    { name: 'remove.ts', kind: 'file' },
                  ],
                  truncated: false,
                },
          checkPaths: async () => ({ status: 'ok', existing: [] }),
        },
      }),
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
    const mounts: SessionFileRootMounts = [
      { rootId: 'member:docs', memberId: 'docs' as ProjectMemberId, mountPath: 'docs' },
    ];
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
});
