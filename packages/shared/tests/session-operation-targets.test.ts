import { describe, expect, it, vi } from 'vitest';
import {
  INCREMENTAL_EXTERNAL_METADATA_CAPABILITY,
  LoroRepo,
  type IncrementalExternalMetadataAdapter,
  type JsonObject,
} from 'loro-repo';
import type { SessionId } from '../src/ids';
import type { SessionMeta } from '../src/schema';
import { collectSessionArchiveTargets } from '../src/session-archive-targets';
import {
  isSessionCollaborationStopped,
  readSessionOperationTargets,
} from '../src/session-operation-targets';
import {
  isValidParentConversationCandidate,
  resolveSessionLogicalParentId,
  validateSetParentConversation,
} from '../src/session-relations';

function session(id: string, relations: Partial<SessionMeta> = {}): SessionMeta {
  return { id: id as SessionId, ...relations } as SessionMeta;
}

function snapshot(sessions: SessionMeta[]): Pick<LoroRepo, 'listDoc'> {
  return {
    listDoc: async () =>
      sessions.map((meta) => ({ docId: `session-${meta.id}`, meta, exists: true })),
  } as Pick<LoroRepo, 'listDoc'>;
}

function mixedTree() {
  const root = session('root');
  const tab = session('tab', { parentSessionId: root.id });
  const opened = session('opened', { openedBySessionId: root.id });
  const openedTab = session('opened-tab', { parentSessionId: opened.id });
  const fromTab = session('from-tab', {
    openedBySessionId: tab.id,
    openedByRootSessionId: root.id,
  });
  const fromTabChild = session('from-tab-child', { parentSessionId: fromTab.id });
  const furtherOpened = session('further-opened', { openedBySessionId: opened.id });
  const routeOnly = session('route-only', { openedByRootSessionId: root.id });
  const foreignTab = session('foreign-tab', {
    parentSessionId: routeOnly.id,
    openedBySessionId: root.id,
  });
  return {
    root,
    tab,
    opened,
    openedTab,
    fromTab,
    fromTabChild,
    furtherOpened,
    routeOnly,
    foreignTab,
  };
}

describe('Session operation target ownership', () => {
  it.each(['archive', 'restore', 'delete'] as const)(
    '%s excludes independently opened Sessions and all of their descendants',
    async (operation) => {
      const tree = mixedTree();
      const repo = snapshot(Object.values(tree));
      expect(await readSessionOperationTargets(repo, tree.root.id, operation)).toEqual([
        tree.root,
        tree.tab,
      ]);
      expect(await readSessionOperationTargets(repo, tree.tab.id, operation)).toEqual([tree.tab]);
      expect(await readSessionOperationTargets(repo, tree.opened.id, operation)).toEqual([
        tree.opened,
        tree.openedTab,
      ]);
    }
  );

  it('archive-tree follows opened Sessions and Tabs downward only', async () => {
    const tree = mixedTree();
    const repo = snapshot(Object.values(tree));
    expect(
      (await readSessionOperationTargets(repo, tree.root.id, 'archive-tree')).map(
        (target) => target.id
      )
    ).toEqual([
      tree.root.id,
      tree.tab.id,
      tree.opened.id,
      tree.fromTab.id,
      tree.openedTab.id,
      tree.furtherOpened.id,
      tree.fromTabChild.id,
    ]);
    // Unlike collaboration, a selected opened Session never pulls in its opener.
    expect(await readSessionOperationTargets(repo, tree.opened.id, 'archive-tree')).toEqual([
      tree.opened,
      tree.openedTab,
      tree.furtherOpened,
    ]);
  });

  it('retains explicit collaboration stop scope through opened Sessions and Tabs', async () => {
    const tree = mixedTree();
    const targets = await readSessionOperationTargets(
      snapshot(Object.values(tree)),
      tree.fromTabChild.id,
      'collaboration'
    );
    expect(targets.map((target) => target.id)).toEqual([
      tree.root.id,
      tree.tab.id,
      tree.opened.id,
      tree.fromTab.id,
      tree.openedTab.id,
      tree.furtherOpened.id,
      tree.fromTabChild.id,
    ]);
  });

  it('deduplicates cyclic legacy containment without traversing opened-by cycles', async () => {
    const root = session('root');
    const tab = session('tab', { parentSessionId: root.id });
    const nested = session('nested', { parentSessionId: tab.id });
    root.parentSessionId = nested.id;
    const opened = session('opened', { openedBySessionId: root.id });
    const child = session('opened-child', { parentSessionId: opened.id });
    root.openedBySessionId = child.id;
    const sessions = [root, tab, nested, opened, child, tab];

    expect(collectSessionArchiveTargets(root.id, sessions)).toEqual([tab, nested]);
    expect(await readSessionOperationTargets(snapshot(sessions), root.id, 'archive')).toEqual([
      root,
      tab,
      nested,
    ]);
    expect(
      (await readSessionOperationTargets(snapshot(sessions), root.id, 'collaboration')).map(
        (target) => target.id
      )
    ).toEqual([tab.id, nested.id, root.id, opened.id, child.id]);
  });

  it('reads real LoroRepo targets from Flock without calling N+1 listDoc or hydrating unrelated sessions', async () => {
    const repo = await LoroRepo.create({});
    try {
      const tree = mixedTree();
      for (const meta of Object.values(tree)) {
        await repo.upsertDocMeta(`session-${meta.id}`, { ...meta, title: `Title ${meta.id}` });
      }
      await repo.upsertDocMeta('session-deleted-tab', {
        id: 'deleted-tab' as SessionId,
        parentSessionId: tree.root.id,
      });
      await repo.deleteDoc('session-deleted-tab');

      const flock = repo.getMeta();
      flock.put(['e', 'session-legacy-child'], true);
      flock.put(['m', 'session-legacy-child'], {
        title: 'Legacy child',
        parentSessionId: tree.root.id,
        removedField: 'stale',
      });
      flock.put(['m', 'session-legacy-child', 'removedField'], 'stale');
      flock.delete(['m', 'session-legacy-child', 'removedField']);

      await repo.upsertDocMeta('session-unrelated-archived', {
        id: 'unrelated-archived' as SessionId,
        isArchived: true,
        steerOperationLedger: { huge: 'payload' } as never,
      });

      const listDocSpy = vi.spyOn(repo, 'listDoc');
      const archiveTargets = await readSessionOperationTargets(repo, tree.root.id, 'archive');
      expect(listDocSpy).not.toHaveBeenCalled();
      expect(archiveTargets.map((s) => s.id)).toEqual([tree.root.id, 'legacy-child', tree.tab.id]);
      const legacyTarget = archiveTargets.find((s) => s.id === 'legacy-child');
      expect(legacyTarget).toMatchObject({
        id: 'legacy-child',
        title: 'Legacy child',
        parentSessionId: tree.root.id,
      });
      expect(legacyTarget).not.toHaveProperty('removedField');

      const collabTargets = await readSessionOperationTargets(
        repo,
        tree.fromTabChild.id,
        'collaboration'
      );
      expect(listDocSpy).not.toHaveBeenCalled();
      const baselineTargets = await readSessionOperationTargets(
        { listDoc: repo.listDoc.bind(repo) },
        tree.fromTabChild.id,
        'collaboration'
      );
      expect(collabTargets.map((s) => s.id)).toEqual(baselineTargets.map((s) => s.id));
      expect(collabTargets.filter((s) => s.id !== 'legacy-child')).toEqual(
        baselineTargets.filter((s) => s.id !== 'legacy-child')
      );

      await expect(
        readSessionOperationTargets(repo, 'deleted-tab' as SessionId, 'restore')
      ).rejects.toThrow('Session metadata missing for deleted-tab');
    } finally {
      await repo.destroy();
    }
  });

  it('reads external-metadata LoroRepo targets via listDoc instead of the empty internal meta Flock', async () => {
    const tree = mixedTree();
    const docs = Object.values(tree).map((meta) => ({
      docId: `session-${meta.id}`,
      deleted: false,
      meta: { ...meta, title: `Title ${meta.id}` } as unknown as JsonObject,
    }));
    const adapter: IncrementalExternalMetadataAdapter<JsonObject> = {
      capability: INCREMENTAL_EXTERNAL_METADATA_CAPABILITY,
      open: async () => ({
        snapshot: { revision: 1, docs, flockDocs: [] },
        unsubscribe: () => {},
      }),
      commit: async () => ({ outcome: 'committed', revision: 1 }),
      flush: async () => ({ outcome: 'committed', revision: 1 }),
    };
    const repo = await LoroRepo.createWithExternalMetadata<JsonObject>({}, adapter);
    try {
      expect(repo.metadataMode).toBe('external');
      expect(() => repo.getMeta()).toThrow(
        'Legacy Meta Flock is unavailable in external metadata mode'
      );

      expect(
        (await readSessionOperationTargets(repo, tree.root.id, 'archive')).map((s) => s.id)
      ).toEqual([tree.root.id, tree.tab.id]);
      const collabIds = (
        await readSessionOperationTargets(repo, tree.fromTabChild.id, 'collaboration')
      ).map((s) => s.id);
      expect(collabIds[0]).toBe(tree.root.id);
      expect(new Set(collabIds)).toEqual(
        new Set([
          tree.root.id,
          tree.tab.id,
          tree.opened.id,
          tree.fromTab.id,
          tree.openedTab.id,
          tree.furtherOpened.id,
          tree.fromTabChild.id,
        ])
      );
    } finally {
      await repo.destroy();
    }
  });

  it('follows mutable parentConversationId over openedBySessionId in Flock and repo snapshots', async () => {
    const repo = await LoroRepo.create({});
    try {
      const rootA = session('root-a', { collaborationStopped: true });
      const rootB = session('root-b');
      const detached = session('detached', {
        openedBySessionId: rootA.id,
        parentConversationId: null,
      });
      const reparented = session('reparented', {
        openedBySessionId: rootA.id,
        parentConversationId: rootB.id,
      });
      const attached = session('attached', {
        parentConversationId: rootA.id,
      });
      for (const meta of [rootA, rootB, detached, reparented, attached]) {
        await repo.upsertDocMeta(`session-${meta.id}`, meta as unknown as JsonObject);
      }

      const archiveTreeA = (await readSessionOperationTargets(repo, rootA.id, 'archive-tree')).map(
        (s) => s.id
      );
      expect(new Set(archiveTreeA)).toEqual(new Set([rootA.id, attached.id]));

      const archiveTreeB = (await readSessionOperationTargets(repo, rootB.id, 'archive-tree')).map(
        (s) => s.id
      );
      expect(new Set(archiveTreeB)).toEqual(new Set([rootB.id, reparented.id]));

      expect(await isSessionCollaborationStopped(repo, detached.id)).toBe(false);
      expect(await isSessionCollaborationStopped(repo, reparented.id)).toBe(false);
      expect(await isSessionCollaborationStopped(repo, attached.id)).toBe(true);
    } finally {
      await repo.destroy();
    }
  });

  it('validates logical parent changes and prevents cycles, tabs, and archived targets', () => {
    const root = session('root');
    const tab = session('tab', { parentSessionId: root.id });
    const child = session('child', { openedBySessionId: root.id });
    const grandchild = session('grandchild', { parentConversationId: child.id });
    const standalone = session('standalone', {
      openedBySessionId: root.id,
      parentConversationId: null,
    });
    const archived = session('archived', { isArchived: true });
    const byId = new Map(
      [root, tab, child, grandchild, standalone, archived].map((entry) => [entry.id, entry])
    );

    expect(resolveSessionLogicalParentId(standalone)).toBeUndefined();
    expect(resolveSessionLogicalParentId(child)).toBe(root.id);
    expect(resolveSessionLogicalParentId(grandchild)).toBe(child.id);

    // Detaching an opened child is valid.
    expect(
      validateSetParentConversation({
        sessionId: child.id,
        parentConversationId: null,
        sessionsById: byId,
      })
    ).toEqual({ ok: true, resolvedParentId: null });

    // Attaching a standalone conversation to a Tab resolves to the Tab's root.
    expect(
      validateSetParentConversation({
        sessionId: standalone.id,
        parentConversationId: tab.id,
        sessionsById: byId,
      })
    ).toEqual({ ok: true, resolvedParentId: root.id });

    // Reject self-parent, transitive cycle, child Tab reparent, and archived endpoints.
    expect(
      validateSetParentConversation({
        sessionId: root.id,
        parentConversationId: root.id,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'self_parent' } });
    expect(
      validateSetParentConversation({
        sessionId: root.id,
        parentConversationId: grandchild.id,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'cycle' } });
    expect(
      validateSetParentConversation({
        sessionId: tab.id,
        parentConversationId: null,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'child_tab_unsupported' } });
    expect(
      validateSetParentConversation({
        sessionId: standalone.id,
        parentConversationId: archived.id,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'parent_archived' } });

    expect(isValidParentConversationCandidate(root.id, grandchild.id, byId)).toBe(false);
    expect(isValidParentConversationCandidate(root.id, standalone.id, byId)).toBe(true);
    expect(isValidParentConversationCandidate(standalone.id, tab.id, byId)).toBe(false);
  });
});
