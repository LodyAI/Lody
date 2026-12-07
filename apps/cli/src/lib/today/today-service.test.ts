import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { afterEach, describe, expect, it } from 'vitest';
import { getSessionRoomId, getTodayDocId, type TodayDate } from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import {
  addToTodayPage,
  collectTodayExportPages,
  editTodayNode,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayNodes,
  resolveTodayTargetRef,
  searchTodayPages,
  updateTodayTodos,
  writeTodayExportToDirectory,
  type TodayServiceContext,
} from './today-service';

function createInMemoryManager() {
  const docs = new Map<string, LoroDoc>();
  const metas = new Map<string, { meta: Record<string, unknown>; deleted?: boolean }>();
  let flushed = 0;

  const manager = {
    repo: {
      metadataMode: 'external' as const,
      listDoc: async () =>
        [...metas.entries()]
          .filter(([, entry]) => !entry.deleted)
          .map(([docId]) => ({ docId, deleted: false })),
      getDocMeta: async (docId: string) => metas.get(docId) ?? null,
      upsertDocMeta: async (docId: string, meta: Record<string, unknown>) => {
        metas.set(docId, { meta });
      },
      openPersistedDoc: async (docId: string) => {
        let doc = docs.get(docId);
        if (!doc) {
          doc = new LoroDoc();
          docs.set(docId, doc);
        }
        return { doc };
      },
      flush: async () => {
        flushed += 1;
      },
    },
    syncMetaOrThrow: async () => {},
    syncDocOrThrow: async () => {},
  } as unknown as LoroDocumentManager;

  return { manager, docs, metas, getFlushed: () => flushed };
}

describe('today-service', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('keeps reads side-effect free, enforces write roles, and redacts restricted session mentions', async () => {
    const { manager, metas } = createInMemoryManager();
    const ctx: TodayServiceContext = {
      manager,
      workspace: { id: 'ws_1', slug: 'team', name: 'Team', role: 'member', contentMode: 'e2ee' },
      requesterUserId: 'alice',
      offline: true,
    };

    // Unregistered day returns exists:false without registering meta.
    const emptyRead = await readTodayPage(ctx, { date: '2026-12-07' });
    expect(emptyRead.exists).toBe(false);
    expect(metas.has(getTodayDocId('alice', '2026-12-07' as TodayDate))).toBe(false);

    // Seed two sessions: one owned by alice (visible), one owned by bob (hidden).
    metas.set(getSessionRoomId('ses_alice' as never), {
      meta: { id: 'ses_alice', userId: 'alice', title: 'Alice OAuth Debug', isArchived: false },
    });
    metas.set(getSessionRoomId('ses_bob' as never), {
      meta: {
        id: 'ses_bob',
        userId: 'bob',
        title: 'Bob Secret Salary Review',
        isArchived: false,
      },
    });

    // Read-only role cannot mutate Today.
    await expect(
      addToTodayPage(
        { ...ctx, workspace: { ...ctx.workspace, role: 'guest' } },
        { date: '2026-12-07', text: 'Should fail' }
      )
    ).rejects.toThrow(/Read-only workspace role/);

    // Add node referencing both sessions.
    const added = await addToTodayPage(ctx, {
      date: '2026-12-07',
      text: 'Check lody://session/ses_alice?workspace=ws_1 and lody://session/ses_bob?workspace=ws_1',
      todo: true,
    });
    expect(added.createdIds).toHaveLength(1);
    expect(added.sync).toBe('offline');
    expect(metas.has(getTodayDocId('alice', '2026-12-07' as TodayDate))).toBe(true);

    // Read redacts bob's hidden session title while showing alice's visible session title.
    const read = await readTodayPage(ctx, { date: '2026-12-07' });
    expect(read.exists).toBe(true);
    expect(read.nodes[0]!.text).toContain('Alice OAuth Debug');
    expect(read.nodes[0]!.text).toContain(
      '[Unavailable session](lody://session/ses_bob?workspace=ws_1)'
    );
    expect(read.nodes[0]!.text).not.toContain('Bob Secret Salary Review');

    const bobMention = read.nodes[0]!.mentions.find((m) => m.id === 'ses_bob');
    expect(bobMention).toEqual({
      kind: 'session',
      id: 'ses_bob',
      accessible: false,
      link: 'lody://session/ses_bob?workspace=ws_1',
    });

    // Export from E2EE workspace writes files with 0600 permissions and redacts restricted titles.
    const { pages } = await collectTodayExportPages(ctx, { date: '2026-12-07' });
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'lody-today-export-'));
    dirs.push(outDir);
    const written = await writeTodayExportToDirectory({
      pages,
      workspaceId: 'ws_1',
      outputDir: outDir,
      format: 'md',
      encrypted: true,
    });
    expect(written.pageCount).toBe(1);
    if (process.platform !== 'win32') {
      expect(statSync(path.join(outDir, '2026-12-07.md')).mode & 0o777).toBe(0o600);
    }
  });

  it('supports canonical links across list, search, edit, todo, same-page move, and rm', async () => {
    const { manager } = createInMemoryManager();
    const ctx: TodayServiceContext = {
      manager,
      workspace: { id: 'ws_1', slug: 'team', name: 'Team', role: 'owner' },
      requesterUserId: 'alice',
      offline: true,
    };

    const a = await addToTodayPage(ctx, {
      date: '2026-12-07',
      text: '- [ ] Parent task\n  - [ ] Subtask one',
      outline: true,
    });
    const b = await addToTodayPage(ctx, {
      date: '2026-12-07',
      text: 'Second root',
    });

    const listed = await listTodayPages(ctx, { from: '2026-12-01', to: '2026-12-07' });
    expect(listed.entries).toHaveLength(1);

    const hits = await searchTodayPages(ctx, { todo: 'open', date: '2026-12-07' });
    expect(hits.hits).toHaveLength(2);
    const childLink = hits.hits[1]!.link;
    expect(childLink).toContain('lody://today/alice/2026-12-07?workspace=ws_1&focus=');

    // Edit via canonical link.
    const edited = await editTodayNode(ctx, {
      ref: childLink,
      text: 'Subtask one updated',
      expectText: 'Subtask one',
    });
    expect(edited.node.text).toBe('Subtask one updated');

    // Toggle todo via canonical link.
    const toggled = await updateTodayTodos(ctx, { refs: [childLink], mode: 'done' });
    expect(toggled.updated[0]!.todo).toBe('done');

    // Same-page move succeeds; cross-day move is explicitly rejected in v1.
    await moveTodayNodes(ctx, { refs: [childLink], under: b.createdLinks[0]! });
    await expect(
      moveTodayNodes(ctx, {
        refs: [childLink],
        under: 'lody://today/alice/2026-12-08?workspace=ws_1&focus=0%401',
      })
    ).rejects.toThrow(/Cross-day or cross-member move is not supported/);

    // Workspace mismatch on link throws cleanly.
    expect(() =>
      resolveTodayTargetRef('lody://today/alice/2026-12-07?workspace=ws_other&focus=0%401', {
        workspaceId: 'ws_1',
        userId: 'alice',
        date: '2026-12-07' as TodayDate,
      })
    ).toThrow(/conflicts with workspace/);

    // Non-recursive rm rejects parent with child, recursive succeeds.
    await expect(
      removeTodayNodes(ctx, { refs: [b.createdLinks[0]!], recursive: false })
    ).rejects.toThrow(/without -r\/--recursive/);
    const removed = await removeTodayNodes(ctx, {
      refs: [b.createdLinks[0]!, a.createdLinks[0]!],
      recursive: true,
    });
    expect(removed.removedLinks).toHaveLength(2);
  });
});
