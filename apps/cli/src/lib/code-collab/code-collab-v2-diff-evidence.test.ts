import { describe, expect, it, vi } from 'vitest';

import {
  mergePendingDiffStoreEvents,
  pendingEventFromStandardDiffEvidence,
  pendingEventsFromStandardDiffEvidence,
  pendingEventsFromAgentEditEvidenceBatch,
  type AgentEditLatestText,
} from './code-collab-v2-diff-evidence';

const WORKSPACE_ROOT = '/workspace';

describe('Code Collab v2 ACP diff evidence normalization', () => {
  it('reconstructs full old text from Claude/opencode/Kimi replacement fragments', async () => {
    const event = await pendingEventFromStandardDiffEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      diff: {
        path: '/workspace/target.txt',
        oldText: 'alpha old line',
        newText: 'alpha new line',
      },
      readCurrentText: async () => 'alpha new line\nbeta stays\n',
    });

    expect(event).toEqual({
      path: '/workspace/target.txt',
      oldText: 'alpha old line\nbeta stays\n',
      newText: 'alpha new line\nbeta stays\n',
      oldTextEvidence: 'strong',
    });
  });

  it('drops ambiguous repeated replacement fragments instead of treating them as full files', async () => {
    const event = await pendingEventFromStandardDiffEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      diff: {
        path: '/workspace/target.txt',
        oldText: 'old',
        newText: 'new',
      },
      readCurrentText: async () => 'new\nnew\n',
    });

    expect(event).toBeNull();
  });

  it('does not accept standard-null evidence when the current file does not match newText', async () => {
    const event = await pendingEventFromStandardDiffEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      diff: {
        path: '/workspace/target.txt',
        oldText: null,
        newText: 'alpha new line\n',
      },
      readCurrentText: async () => 'alpha old line\n',
    });

    expect(event).toBeNull();
  });

  it('lets later strong evidence repair a tentative standard-null oldText', () => {
    const merged = mergePendingDiffStoreEvents([
      {
        path: '/workspace/target.txt',
        oldText: null,
        newText: 'alpha new line\nbeta stays\n',
        oldTextEvidence: 'standard-null',
      },
      {
        path: '/workspace/target.txt',
        oldText: 'alpha old line\nbeta stays\n',
        newText: 'alpha new line\nbeta stays\n',
        oldTextEvidence: 'strong',
      },
    ]);

    expect(merged).toEqual([
      {
        path: '/workspace/target.txt',
        oldText: 'alpha old line\nbeta stays\n',
        newText: 'alpha new line\nbeta stays\n',
      },
    ]);
  });
});

describe('pendingEventsFromAgentEditEvidenceBatch', () => {
  it('verifies contentDiff and replacement pairs against disk and rejects mismatched contentDiff', async () => {
    const getLatestText = vi.fn(async (): Promise<AgentEditLatestText> => ({
      status: 'tracked',
      text: 'chained old\n',
    }));

    const exact = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        {
          changeType: 'update',
          path: '/workspace/a.ts',
          contentDiff: { oldText: 'reported old\n', newText: 'new\n' },
        },
      ],
      getLatestText,
      readCurrentText: async () => 'new\n',
    });
    expect(exact).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/a.ts',
          oldText: 'reported old\n',
          newText: 'new\n',
          oldTextEvidence: 'strong',
        },
      ],
    });
    expect(getLatestText).not.toHaveBeenCalled();

    const fragment = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        {
          changeType: 'update',
          path: '/workspace/b.ts',
          contentDiff: { oldText: 'before line', newText: 'after line' },
        },
        {
          changeType: 'update',
          path: '/workspace/c.ts',
          replacement: { oldText: 'foo', newText: 'bar' },
        },
      ],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async (p) =>
        p.endsWith('b.ts') ? 'header\nafter line\nfooter\n' : 'x bar y\n',
    });
    expect(fragment).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/b.ts',
          oldText: 'header\nbefore line\nfooter\n',
          newText: 'header\nafter line\nfooter\n',
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/c.ts',
          oldText: 'x foo y\n',
          newText: 'x bar y\n',
          oldTextEvidence: 'strong',
        },
      ],
    });

    const mismatched = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        {
          changeType: 'update',
          path: '/workspace/a.ts',
          contentDiff: {
            oldText: '',
            newText: 'diff --git /workspace/a.ts /workspace/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
          },
        },
      ],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async () => 'line 1\nnew\nline 3\n',
    });
    expect(mismatched).toEqual({
      ok: false,
      failure: {
        path: '/workspace/a.ts',
        changeType: 'update',
        latestTextStatus: 'untracked',
      },
    });
  });

  it('reverse-applies sequential multi-hunk patches to the same file in one turn without calling getLatestText', async () => {
    const getLatestText = vi.fn(async (): Promise<AgentEditLatestText> => ({
      status: 'untracked',
    }));
    const multiHunkPatch1 = [
      'diff --git /workspace/a.ts /workspace/a.ts',
      '--- /workspace/a.ts',
      '+++ /workspace/a.ts',
      '@@ -1,3 +1,3 @@',
      '-line 1 old',
      '+line 1 mid',
      ' line 2',
      ' line 3',
      '@@ -6,3 +6,3 @@',
      ' line 6',
      '-line 7 old',
      '+line 7 new',
      ' line 8',
      '',
    ].join('\n');
    const patch2 = [
      'diff --git /workspace/a.ts /workspace/a.ts',
      '--- /workspace/a.ts',
      '+++ /workspace/a.ts',
      '@@ -1,3 +1,3 @@',
      '-line 1 mid',
      '+line 1 final',
      ' line 2',
      ' line 3',
      '',
    ].join('\n');
    const current = [
      'line 1 final',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7 new',
      'line 8',
      '',
    ].join('\n');

    const result = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        { path: '/workspace/a.ts', changeType: 'update', unifiedDiff: multiHunkPatch1 },
        { path: '/workspace/a.ts', changeType: 'update', unifiedDiff: patch2 },
      ],
      getLatestText,
      readCurrentText: async () => current,
    });

    expect(result).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/a.ts',
          oldText: [
            'line 1 old',
            'line 2',
            'line 3',
            'line 4',
            'line 5',
            'line 6',
            'line 7 old',
            'line 8',
            '',
          ].join('\n'),
          newText: current,
          oldTextEvidence: 'strong',
        },
      ],
    });
    expect(getLatestText).not.toHaveBeenCalled();
  });

  it('preserves add-then-modify and modify-then-delete chains within one turn', async () => {
    const files = new Map<string, string | null>([
      ['/workspace/created.ts', 'v2\n'],
      ['/workspace/removed.ts', null],
    ]);
    const result = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        {
          path: '/workspace/created.ts',
          changeType: 'add',
          unifiedDiff:
            'diff --git /workspace/created.ts /workspace/created.ts\nnew file mode 100644\n--- /dev/null\n+++ /workspace/created.ts\n@@ -0,0 +1 @@\n+v1\n',
        },
        {
          path: '/workspace/created.ts',
          changeType: 'update',
          unifiedDiff:
            'diff --git /workspace/created.ts /workspace/created.ts\n--- /workspace/created.ts\n+++ /workspace/created.ts\n@@ -1 +1 @@\n-v1\n+v2\n',
        },
        {
          path: '/workspace/removed.ts',
          changeType: 'update',
          unifiedDiff:
            'diff --git /workspace/removed.ts /workspace/removed.ts\n--- /workspace/removed.ts\n+++ /workspace/removed.ts\n@@ -1 +1 @@\n-orig\n+mid\n',
        },
        {
          path: '/workspace/removed.ts',
          changeType: 'delete',
          unifiedDiff:
            'diff --git /workspace/removed.ts /workspace/removed.ts\ndeleted file mode 100644\n--- /workspace/removed.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-mid\n',
        },
      ],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async (p) => files.get(p) ?? null,
    });

    expect(result).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/created.ts',
          oldText: null,
          newText: 'v2\n',
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/removed.ts',
          oldText: 'orig\n',
          newText: null,
          oldTextEvidence: 'strong',
        },
      ],
    });
  });

  it('handles empty delete, no-trailing-newline delete, CRLF edit, pure rename, and move-then-edit', async () => {
    const files = new Map<string, string | null>([
      ['/workspace/empty-del.ts', null],
      ['/workspace/no-nl-del.ts', null],
      ['/workspace/crlf.ts', 'bar\r\nbaz\r\n'],
      ['/workspace/renamed-new.ts', 'same text\n'],
      ['/workspace/moved-new.ts', 'final line\n'],
    ]);

    const result = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        {
          path: '/workspace/empty-del.ts',
          changeType: 'delete',
          unifiedDiff:
            'diff --git /workspace/empty-del.ts /workspace/empty-del.ts\ndeleted file mode 100644\n',
        },
        {
          path: '/workspace/no-nl-del.ts',
          changeType: 'delete',
          unifiedDiff:
            'diff --git /workspace/no-nl-del.ts /workspace/no-nl-del.ts\ndeleted file mode 100644\n--- /workspace/no-nl-del.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const gone = true;\n\\ No newline at end of file\n',
        },
        {
          path: '/workspace/crlf.ts',
          changeType: 'update',
          unifiedDiff:
            'diff --git /workspace/crlf.ts /workspace/crlf.ts\n--- /workspace/crlf.ts\n+++ /workspace/crlf.ts\n@@ -1,2 +1,2 @@\n-foo\r\n+bar\r\n baz\r\n',
        },
        {
          changeType: 'move',
          path: '/workspace/renamed-old.ts',
          movePath: '/workspace/renamed-new.ts',
          unifiedDiff:
            'diff --git /workspace/renamed-old.ts /workspace/renamed-new.ts\nsimilarity index 100%\nrename from /workspace/renamed-old.ts\nrename to /workspace/renamed-new.ts\n',
        },
        {
          changeType: 'move',
          path: '/workspace/moved-old.ts',
          movePath: '/workspace/moved-new.ts',
          unifiedDiff:
            'diff --git /workspace/moved-old.ts /workspace/moved-new.ts\nrename from /workspace/moved-old.ts\nrename to /workspace/moved-new.ts\n--- /workspace/moved-old.ts\n+++ /workspace/moved-new.ts\n@@ -1 +1 @@\n-old line\n+mid line\n',
        },
        {
          path: '/workspace/moved-new.ts',
          changeType: 'update',
          unifiedDiff:
            'diff --git /workspace/moved-new.ts /workspace/moved-new.ts\n--- /workspace/moved-new.ts\n+++ /workspace/moved-new.ts\n@@ -1 +1 @@\n-mid line\n+final line\n',
        },
      ],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async (p) => files.get(p) ?? null,
    });

    expect(result).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/empty-del.ts',
          oldText: '',
          newText: null,
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/no-nl-del.ts',
          oldText: 'export const gone = true;',
          newText: null,
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/crlf.ts',
          oldText: 'foo\r\nbaz\r\n',
          newText: 'bar\r\nbaz\r\n',
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/renamed-old.ts',
          oldText: 'same text\n',
          newText: null,
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/renamed-new.ts',
          oldText: null,
          newText: 'same text\n',
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/moved-old.ts',
          oldText: 'old line\n',
          newText: null,
          oldTextEvidence: 'strong',
        },
        {
          path: '/workspace/moved-new.ts',
          oldText: null,
          newText: 'final line\n',
          oldTextEvidence: 'strong',
        },
      ],
    });
  });

  it('falls back to getLatestText on patch mismatch or missing pre-image when tracked and fails cleanly when untracked', async () => {
    const mismatchPatch =
      'diff --git /workspace/a.ts /workspace/a.ts\n--- /workspace/a.ts\n+++ /workspace/a.ts\n@@ -1 +1 @@\n-expected old\n+expected new\n';

    const untracked = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [{ path: '/workspace/a.ts', changeType: 'update', unifiedDiff: mismatchPatch }],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async () => 'externally modified\n',
    });
    expect(untracked).toEqual({
      ok: false,
      failure: {
        path: '/workspace/a.ts',
        changeType: 'update',
        latestTextStatus: 'untracked',
      },
    });

    const untrackedDelete = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [{ path: '/workspace/a.ts', changeType: 'delete' }],
      getLatestText: async () => ({ status: 'untracked' }),
      readCurrentText: async () => null,
    });
    expect(untrackedDelete).toEqual({
      ok: false,
      failure: {
        path: '/workspace/a.ts',
        changeType: 'delete',
        latestTextStatus: 'untracked',
      },
    });

    const tracked = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [{ path: '/workspace/a.ts', changeType: 'update', unifiedDiff: mismatchPatch }],
      getLatestText: async () => ({ status: 'tracked', text: 'prior recorded\n' }),
      readCurrentText: async () => 'externally modified\n',
    });
    expect(tracked).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/a.ts',
          oldText: 'prior recorded\n',
          newText: 'externally modified\n',
          oldTextEvidence: 'strong',
        },
      ],
    });
  });
});
