import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { SessionHistoryInput, SessionId } from '@lody/shared';
import {
  applyDomainEventToEntityStore,
  asAgentWireSessionId,
  createAcpEntityStore,
  resolveEntitySessionScope,
  setRootWireSession,
} from '@lody/shared/agent-domain';

import { mapV2SessionNotification } from '@/agent/drivers/v2/v2-event-mapper';
import { projectEntityTransitionsToLegacyNotifications } from '@/agent/drivers/v2/v2-legacy-compat';
import { handleACPUpdateMessage, type AcpAgentEditEvidence } from '@/lib/acp/history';
import { applyNotificationOnHistory } from '@/lib/acp/history-apply';
import type { SessionDocument } from '@/lib/loro/doc';
import { CodeCollabV2DiffStore } from './code-collab-v2-diff-store';
import {
  mergePendingDiffStoreEvents,
  pendingEventFromAgentEditEvidence,
  pendingEventFromStandardDiffEvidence,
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

describe('pendingEventFromAgentEditEvidence', () => {
  it('prefers the verified agent-reported pre-image over chaining', async () => {
    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: {
        path: '/workspace/a.ts',
        changeType: 'update',
        contentOldText: 'reported old\n',
        contentNewText: 'new\n',
      },
      latestText: { status: 'tracked', text: 'chained old\n' },
      readCurrentText: async () => 'new\n',
    });
    expect(event).toMatchObject({
      oldText: 'reported old\n',
      newText: 'new\n',
      oldTextEvidence: 'strong',
    });
  });

  it('rejects unverified contentOldText when contentNewText is missing or mismatches disk so whole files are never recorded as additions', async () => {
    const withoutNewText = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/a.ts', changeType: 'update', contentOldText: '' },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'line 1\nline 2\nline 3\n',
    });
    expect(withoutNewText).toBeNull();

    const mismatchedNewText = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: {
        path: '/workspace/a.ts',
        changeType: 'update',
        contentOldText: '',
        contentNewText: 'diff --git /workspace/a.ts /workspace/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'line 1\nnew\nline 3\n',
    });
    expect(mismatchedNewText).toBeNull();
  });

  it('reconstructs old text from fragment contentOldText/contentNewText when uniquely matched on disk', async () => {
    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: {
        path: '/workspace/a.ts',
        changeType: 'update',
        contentOldText: 'before line',
        contentNewText: 'after line',
      },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'header\nafter line\nfooter\n',
    });
    expect(event).toMatchObject({
      oldText: 'header\nbefore line\nfooter\n',
      newText: 'header\nafter line\nfooter\n',
      oldTextEvidence: 'strong',
    });
  });

  it('reconstructs old text from a single fragment replacement', async () => {
    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/a.ts', changeType: 'update', oldString: 'foo', newString: 'bar' },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'x bar y\n',
    });
    expect(event).toMatchObject({
      oldText: 'x foo y\n',
      newText: 'x bar y\n',
      oldTextEvidence: 'strong',
    });
  });

  it('reconstructs old text from a multi-hunk unified git patch', async () => {
    const patch = [
      'diff --git /workspace/multi.ts /workspace/multi.ts',
      '--- /workspace/multi.ts',
      '+++ /workspace/multi.ts',
      '@@ -1,3 +1,3 @@',
      '-line 1 old',
      '+line 1 new',
      ' line 2',
      ' line 3',
      '@@ -7,3 +7,3 @@',
      ' line 7',
      '-line 8 old',
      '+line 8 new',
      ' line 9',
      '',
    ].join('\n');
    const current = [
      'line 1 new',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8 new',
      'line 9',
      '',
    ].join('\n');

    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/multi.ts', changeType: 'update', unifiedDiff: patch },
      latestText: { status: 'untracked' },
      readCurrentText: async () => current,
    });
    expect(event).toEqual({
      path: '/workspace/multi.ts',
      oldText: [
        'line 1 old',
        'line 2',
        'line 3',
        'line 4',
        'line 5',
        'line 6',
        'line 7',
        'line 8 old',
        'line 9',
        '',
      ].join('\n'),
      newText: current,
      oldTextEvidence: 'strong',
    });
  });

  it('keeps oldText null for an added file even when a unified add patch is provided', async () => {
    const addPatch = [
      'diff --git /workspace/added.ts /workspace/added.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ /workspace/added.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1;',
      '+export const b = 2;',
      '',
    ].join('\n');

    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/added.ts', changeType: 'add', unifiedDiff: addPatch },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'export const a = 1;\nexport const b = 2;\n',
    });
    expect(event).toEqual({
      path: '/workspace/added.ts',
      oldText: null,
      newText: 'export const a = 1;\nexport const b = 2;\n',
      oldTextEvidence: 'strong',
    });
  });

  it('rejects an untracked update with no pre-image instead of seeding a fake empty diff', async () => {
    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/a.ts', changeType: 'update' },
      latestText: { status: 'untracked' },
      readCurrentText: async () => 'whole file\n',
    });
    expect(event).toBeNull();
  });

  it('skips an untracked delete with no pre-image', async () => {
    const event = await pendingEventFromAgentEditEvidence({
      workspaceRoot: WORKSPACE_ROOT,
      edit: { path: '/workspace/a.ts', changeType: 'delete' },
      latestText: { status: 'untracked' },
      readCurrentText: async () => null,
    });
    expect(event).toBeNull();
  });
});

describe('pendingEventsFromAgentEditEvidenceBatch', () => {
  it('reverse-applies sequential patches to the same file in a single turn without calling getLatestText', async () => {
    const getLatestText = vi.fn(async (): Promise<AgentEditLatestText> => ({
      status: 'untracked',
    }));
    const patch1 =
      'diff --git /workspace/a.ts /workspace/a.ts\n--- /workspace/a.ts\n+++ /workspace/a.ts\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n';
    const patch2 =
      'diff --git /workspace/a.ts /workspace/a.ts\n--- /workspace/a.ts\n+++ /workspace/a.ts\n@@ -1,3 +1,3 @@\n alpha\n BETA\n-gamma\n+GAMMA\n';

    const result = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot: WORKSPACE_ROOT,
      edits: [
        { path: '/workspace/a.ts', changeType: 'update', unifiedDiff: patch1 },
        { path: '/workspace/a.ts', changeType: 'update', unifiedDiff: patch2 },
      ],
      getLatestText,
      readCurrentText: async () => 'alpha\nBETA\nGAMMA\n',
    });

    expect(result).toEqual({
      ok: true,
      events: [
        {
          path: '/workspace/a.ts',
          oldText: 'alpha\nbeta\ngamma\n',
          newText: 'alpha\nBETA\nGAMMA\n',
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

  it('handles empty add, empty delete, no-trailing-newline delete, CRLF edit, pure rename, and move-then-edit', async () => {
    const files = new Map<string, string | null>([
      ['/workspace/empty-add.ts', ''],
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
          path: '/workspace/empty-add.ts',
          changeType: 'add',
          unifiedDiff:
            'diff --git /workspace/empty-add.ts /workspace/empty-add.ts\nnew file mode 100644\n',
        },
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
          path: '/workspace/renamed-old.ts',
          movePath: '/workspace/renamed-new.ts',
          changeType: 'update',
          unifiedDiff:
            'diff --git /workspace/renamed-old.ts /workspace/renamed-new.ts\nsimilarity index 100%\nrename from /workspace/renamed-old.ts\nrename to /workspace/renamed-new.ts\n',
        },
        {
          path: '/workspace/moved-old.ts',
          movePath: '/workspace/moved-new.ts',
          changeType: 'update',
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
          path: '/workspace/empty-add.ts',
          oldText: null,
          newText: '',
          oldTextEvidence: 'strong',
        },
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

  it('falls back to getLatestText on patch mismatch when tracked and fails cleanly when untracked', async () => {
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

  it('end-to-end: persists accurate per-turn hunks for Codex ACP v2 multi-hunk and multi-file git_patch into CodeCollabV2DiffStore', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-v2-git-patch-e2e-'));
    const workspaceRoot = path.join(tmpDir, 'workspace');
    const dbPath = path.join(tmpDir, 'diff-store.sqlite3');
    const diffStore = new CodeCollabV2DiffStore('ws-v2-e2e', { dbPath });
    try {
      await fs.mkdir(workspaceRoot, { recursive: true });
      const editFile = path.join(workspaceRoot, 'notes.md');
      const addFile = path.join(workspaceRoot, 'created.ts');
      const deletedFile = path.join(workspaceRoot, 'obsolete.ts');

      const finalEditText = [
        '# Title',
        'line 2 updated',
        'line 3',
        'line 4',
        'line 5',
        'line 6',
        'line 7 updated',
        'line 8',
        '',
      ].join('\n');
      const finalAddText = 'export const created = true;\n';
      await fs.writeFile(editFile, finalEditText, 'utf8');
      await fs.writeFile(addFile, finalAddText, 'utf8');

      let history: SessionHistoryInput[] = [];
      const applyAgentBatch = async (input: {
        notifications?: Parameters<typeof applyNotificationOnHistory>[1];
        targetAssistantEntryId?: string;
      }) => {
        if (input.notifications?.length) {
          history = applyNotificationOnHistory(history, input.notifications, undefined, {
            ...(input.targetAssistantEntryId
              ? { targetAssistantEntryId: input.targetAssistantEntryId }
              : {}),
          });
        }
        return {
          status: 'accepted' as const,
          receipt: {
            sessionId: 'sess-e2e' as SessionId,
            kind: 'apply-agent-batch' as const,
            turnIds: input.targetAssistantEntryId ? [input.targetAssistantEntryId] : [],
          },
        };
      };
      const doc = {
        sessionId: 'sess-e2e' as SessionId,
        getHistory: () => history,
        setPlan: async () => {},
        agentWrites: { applyAgentBatch },
        sessionData: {
          commands: {},
          history: {
            count: async () => history.length,
            readAt: async () => ({ state: 'missing' as const }),
            readTurn: async () => ({ state: 'missing' as const }),
            readRange: async () => [],
            readDirectory: async () => [],
            observe: () => ({ initial: Promise.resolve([]), unsubscribe: () => {} }),
          },
          durability: { waitDurable: async () => {} },
        },
      } as unknown as SessionDocument;

      const store = createAcpEntityStore();
      const wireId = 'wire-e2e';
      setRootWireSession(store, asAgentWireSessionId(wireId));
      const resolveScope = (sid: string) =>
        resolveEntitySessionScope(store, asAgentWireSessionId(sid));

      const edits: AcpAgentEditEvidence[] = [];
      const feedV2 = async (notification: v2.UpdateSessionNotification) => {
        const events = mapV2SessionNotification(notification, resolveScope);
        const transitions = events.map((ev) => applyDomainEventToEntityStore(store, ev));
        const legacy = projectEntityTransitionsToLegacyNotifications(transitions, wireId);
        for (const item of legacy) {
          await handleACPUpdateMessage(doc, item, {
            targetAssistantEntryId: 'turn-1',
            editCallback: (batch) => {
              edits.push(...batch);
            },
          });
        }
      };

      const multiHunkPatch = [
        `diff --git ${editFile} ${editFile}`,
        `--- ${editFile}`,
        `+++ ${editFile}`,
        '@@ -1,3 +1,3 @@',
        ' # Title',
        '-line 2 original',
        '+line 2 updated',
        ' line 3',
        '@@ -6,3 +6,3 @@',
        ' line 6',
        '-line 7 original',
        '+line 7 updated',
        ' line 8',
        '',
      ].join('\n');
      const addPatch = [
        `diff --git ${addFile} ${addFile}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ ${addFile}`,
        '@@ -0,0 +1 @@',
        '+export const created = true;',
        '',
      ].join('\n');
      const deletePatch = [
        `diff --git ${deletedFile} ${deletedFile}`,
        'deleted file mode 100644',
        `--- ${deletedFile}`,
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-const oldOne = 1;',
        '-const oldTwo = 2;',
        '',
      ].join('\n');

      await feedV2({
        sessionId: wireId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'fc-1',
          title: 'Editing files',
          kind: 'edit',
          status: 'in_progress',
          content: [
            {
              type: 'diff',
              changes: [{ operation: 'modify', path: editFile }],
              patch: { format: 'git_patch', text: multiHunkPatch },
            },
            {
              type: 'diff',
              changes: [{ operation: 'add', path: addFile }],
              patch: { format: 'git_patch', text: addPatch },
            },
            {
              type: 'diff',
              changes: [{ operation: 'delete', path: deletedFile }],
              patch: { format: 'git_patch', text: deletePatch },
            },
          ],
          locations: [{ path: editFile }, { path: addFile }, { path: deletedFile }],
        },
      });
      await feedV2({
        sessionId: wireId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'fc-1',
          status: 'completed',
        },
      });

      const batchResult = await pendingEventsFromAgentEditEvidenceBatch({
        workspaceRoot,
        edits,
        getLatestText: (relativePath) =>
          diffStore.getLatestText({
            ownerSessionId: 'sess-e2e' as SessionId,
            path: relativePath,
          }),
      });
      expect(batchResult.ok).toBe(true);
      if (!batchResult.ok) return;

      const fileDiffs = await diffStore.recordTurnDiffs({
        workspaceRoot,
        ownerSessionId: 'sess-e2e' as SessionId,
        turnId: 'turn-1',
        events: mergePendingDiffStoreEvents(batchResult.events),
      });

      expect(fileDiffs).toEqual(
        expect.arrayContaining([
          { filePath: 'notes.md', add: 2, del: 2 },
          { filePath: 'created.ts', add: 1, del: 0 },
          { filePath: 'obsolete.ts', add: 0, del: 2 },
        ])
      );

      const notesSnapshot = await diffStore.getTurnDiffSnapshot({
        ownerSessionId: 'sess-e2e' as SessionId,
        turnId: 'turn-1',
        path: 'notes.md',
      });
      expect(notesSnapshot).toEqual({
        status: 'ready',
        oldText: [
          '# Title',
          'line 2 original',
          'line 3',
          'line 4',
          'line 5',
          'line 6',
          'line 7 original',
          'line 8',
          '',
        ].join('\n'),
        newText: finalEditText,
      });
    } finally {
      await diffStore.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
