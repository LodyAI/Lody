import { describe, expect, it, vi } from 'vitest';
import {
  INCREMENTAL_EXTERNAL_METADATA_CAPABILITY,
  LoroRepo,
  type IncrementalExternalMetadataAdapter,
  type JsonObject,
} from 'loro-repo';
import type { SessionId } from '../src/ids';
import type { SessionMeta } from '../src/schema';
import {
  isSessionCollaborationStopped,
  openSessionArchiveTargetIndex,
  readSessionOperationTargets,
  resolveSessionOperationTargetsFromMetas,
} from '../src/session-operation-targets';
import {
  archiveSettlementStep,
  collectSessionArchiveTargets,
  filterValidParentConversationCandidates,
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

  it('prunes protected logical branches and honors local PR lifecycle after archive', () => {
    const { root, tab, opened, openedTab, routeOnly } = mixedTree();
    const reachable = new Set([root.id, tab.id]);
    const url = 'https://github.com/org/repo/pull/1';
    const step = (fields: Partial<SessionMeta> & { activityAt?: number }) =>
      archiveSettlementStep({ ...opened, ...fields }, reachable, 100);
    for (const fields of [
      { parentConversationId: null },
      { parentConversationId: routeOnly.id },
      { status: { type: 'running' } },
      { status: { type: 'requestPermission' } },
      { latestUserMsgId: 'pending' },
      { snoozedUntil: 101 },
      { pullRequests: [{ url, status: 'open' }] },
      { pullRequests: [{ url, status: 'draft' }] },
      {
        pullRequests: [{ url, status: 'closed' }],
        [`prLifecycle:webhook:${url}`]: { s: 'open', u: 2 },
      },
    ] satisfies Partial<SessionMeta>[]) {
      expect(step(fields)).toBe('prune');
    }
    expect(archiveSettlementStep(tab, reachable, 100)).toBe('prune');
    expect(archiveSettlementStep({ ...tab, isArchived: true }, reachable, 100)).toBe('descend');
    const group = (fields: Partial<SessionMeta>) =>
      archiveSettlementStep(opened, reachable, 100, [{ ...openedTab, ...fields }]);
    expect(group({ lastMessageAt: 152 })).toBe(152);
    expect(group({ status: { type: 'running' } })).toBe('prune');
    expect(group({ pullRequests: [{ url, status: 'draft' }] })).toBe('prune');
    expect(group({ isArchived: true, lastMessageAt: 152 })).toBe(100);
    expect(step({ openedBySessionId: routeOnly.id, parentConversationId: root.id })).toBe(100);
    expect(
      step({
        pullRequests: [{ url, status: 'open' }],
        [`prLifecycle:machine:${url}`]: { s: 'merged', u: 2 },
      })
    ).toBe(100);
    expect(step({ createdAt: new Date(150).toISOString(), lastMessageAt: 120 })).toBe(150);
    expect(step({ settledAt: 30, activityAt: 151 })).toBe(151);
    expect(step({ settledAt: 30, lastMessageAt: 30 })).toBe('descend');
  });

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

  it('follows mutable parentConversationId over openedBySessionId in Flock and listDoc snapshots', async () => {
    const repo = await LoroRepo.create({});
    try {
      const archivedParent = session('archived-parent', { isArchived: true });
      const rootA = session('root-a', {
        collaborationStopped: true,
        openedBySessionId: archivedParent.id,
      });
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
      const containedTab = session('contained-tab', {
        parentSessionId: rootB.id,
        parentConversationId: rootA.id,
      });
      const archivedChild = session('archived-child', {
        isArchived: true,
        openedBySessionId: rootB.id,
      });
      const archivedBridge = session('archived-bridge', {
        isArchived: true,
        openedBySessionId: rootA.id,
      });
      const activeGrandchild = session('active-grandchild', {
        openedBySessionId: archivedBridge.id,
      });
      const allMetas = [
        archivedParent,
        rootA,
        rootB,
        detached,
        reparented,
        attached,
        containedTab,
        archivedChild,
        archivedBridge,
        activeGrandchild,
      ];
      for (const meta of allMetas) {
        await repo.upsertDocMeta(`session-${meta.id}`, meta as unknown as JsonObject);
      }

      const sortedMetas = [...allMetas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const listDocRepo = { listDoc: repo.listDoc.bind(repo) };
      for (const targetRepo of [repo, listDocRepo]) {
        const archiveTreeA = (
          await readSessionOperationTargets(targetRepo, rootA.id, 'archive-tree')
        ).map((s) => s.id);
        expect(new Set(archiveTreeA)).toEqual(
          new Set([rootA.id, attached.id, archivedBridge.id, activeGrandchild.id])
        );

        const archiveTreeB = (
          await readSessionOperationTargets(targetRepo, rootB.id, 'archive-tree')
        ).map((s) => s.id);
        expect(new Set(archiveTreeB)).toEqual(
          new Set([rootB.id, reparented.id, containedTab.id, archivedChild.id])
        );

        const collabFromAttached = (
          await readSessionOperationTargets(targetRepo, attached.id, 'collaboration')
        ).map((s) => s.id);
        expect(collabFromAttached[0]).toBe(rootA.id);
        expect(new Set(collabFromAttached)).toEqual(
          new Set([rootA.id, attached.id, archivedBridge.id, activeGrandchild.id])
        );
      }

      for (const operation of [
        'archive',
        'archive-tree',
        'restore',
        'delete',
        'collaboration',
      ] as const) {
        for (const targetId of [
          rootA.id,
          rootB.id,
          archivedChild.id,
          activeGrandchild.id,
        ] as const) {
          const flockTargets = await readSessionOperationTargets(repo, targetId, operation);
          const listDocTargets = await readSessionOperationTargets(
            listDocRepo,
            targetId,
            operation
          );
          const metaTargets = resolveSessionOperationTargetsFromMetas(
            sortedMetas,
            targetId,
            operation
          );
          expect(flockTargets).toEqual(listDocTargets);
          expect(flockTargets).toEqual(metaTargets);
        }
      }

      expect(await isSessionCollaborationStopped(repo, detached.id)).toBe(false);
      expect(await isSessionCollaborationStopped(repo, reparented.id)).toBe(false);
      expect(await isSessionCollaborationStopped(repo, attached.id)).toBe(true);
      expect(await isSessionCollaborationStopped(repo, containedTab.id)).toBe(false);
    } finally {
      await repo.destroy();
    }
  });

  it('validates logical parent changes and computes valid candidates in one pass', () => {
    const root = session('root');
    const tab = session('tab', { parentSessionId: root.id });
    const openedFromTab = session('opened-from-tab', { openedBySessionId: tab.id });
    const child = session('child', { openedBySessionId: root.id });
    const grandchild = session('grandchild', { parentConversationId: child.id });
    const standalone = session('standalone', {
      openedBySessionId: root.id,
      parentConversationId: null,
    });
    const archived = session('archived', { isArchived: true });
    const all = [root, tab, openedFromTab, child, grandchild, standalone, archived];
    const byId = new Map(all.map((entry) => [entry.id, entry]));

    expect(
      validateSetParentConversation({
        sessionId: child.id,
        parentConversationId: null,
        sessionsById: byId,
      })
    ).toEqual({ ok: true, resolvedParentId: null });

    expect(
      validateSetParentConversation({
        sessionId: standalone.id,
        parentConversationId: tab.id,
        sessionsById: byId,
      })
    ).toEqual({ ok: true, resolvedParentId: root.id });

    expect(
      validateSetParentConversation({
        sessionId: root.id,
        parentConversationId: tab.id,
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
        sessionId: root.id,
        parentConversationId: openedFromTab.id,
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
        sessionId: archived.id,
        parentConversationId: root.id,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'session_archived' } });
    expect(
      validateSetParentConversation({
        sessionId: standalone.id,
        parentConversationId: archived.id,
        sessionsById: byId,
      })
    ).toMatchObject({ ok: false, error: { code: 'parent_archived' } });

    expect(filterValidParentConversationCandidates(root.id, all).map((s) => s.id)).toEqual([
      standalone.id,
    ]);
    expect(filterValidParentConversationCandidates(standalone.id, all).map((s) => s.id)).toEqual([
      root.id,
      openedFromTab.id,
      child.id,
      grandchild.id,
    ]);
    expect(filterValidParentConversationCandidates(tab.id, all)).toEqual([]);
  });

  it.each(['legacy', 'external'] as const)(
    'openSessionArchiveTargetIndex resolves containment batches once and tracks live tab changes in %s mode',
    async (mode) => {
      const rootA = session('root-a', { title: 'Root A', isArchived: false });
      const tabA = session('tab-a', { parentSessionId: rootA.id, isArchived: false });
      const openedA = session('opened-a', { openedBySessionId: rootA.id, isArchived: false });
      const rootB = session('root-b', { title: 'Root B', isArchived: false });
      const deletedRoot = session('deleted-root', { title: 'Deleted', isArchived: false });

      const repo = await LoroRepo.create({});
      try {
        for (const entry of [rootA, tabA, openedA, rootB, deletedRoot]) {
          await repo.upsertDocMeta(`session-${entry.id}`, entry);
        }
        await repo.deleteDoc(`session-${deletedRoot.id}`);

        let listDocCalls = 0;
        const targetRepo =
          mode === 'external'
            ? {
                metadataMode: 'external' as const,
                listDoc: async (query?: Parameters<LoroRepo['listDoc']>[0]) => {
                  listDocCalls += 1;
                  return repo.listDoc(query);
                },
                getDocMeta: repo.getDocMeta.bind(repo),
                getDocMetaMany: repo.getDocMetaMany.bind(repo),
                watch: repo.watch.bind(repo),
              }
            : repo;

        const index = await openSessionArchiveTargetIndex(targetRepo);
        try {
          const first = await index.readTargetsForRoots([rootA.id, deletedRoot.id]);
          expect(first.targetsByRoot.get(rootA.id)?.map((s) => s.id)).toEqual([rootA.id, tabA.id]);
          expect(first.errorsByRoot.get(deletedRoot.id)?.message).toMatch(/missing/i);

          // A new Tab created for rootB between chunks is discovered via repo.watch without rescanning.
          const lateTabB = session('late-tab-b', { parentSessionId: rootB.id, isArchived: false });
          await repo.upsertDocMeta(`session-${lateTabB.id}`, lateTabB);
          await repo.upsertDocMeta(`session-${rootB.id}`, { title: 'Root B Updated' });

          const second = await index.readTargetsForRoots([rootB.id]);
          expect(second.targetsByRoot.get(rootB.id)?.map((s) => s.id)).toEqual([
            rootB.id,
            lateTabB.id,
          ]);
          expect(second.targetsByRoot.get(rootB.id)?.[0]?.title).toBe('Root B Updated');

          // Deleting a Tab removes it from subsequent chunk reads.
          await repo.deleteDoc(`session-${lateTabB.id}`);
          const third = await index.readTargetsForRoots([rootB.id]);
          expect(third.targetsByRoot.get(rootB.id)?.map((s) => s.id)).toEqual([rootB.id]);

          if (mode === 'external') {
            expect(listDocCalls).toBe(1);
          }
        } finally {
          index.close();
        }
      } finally {
        await repo.destroy();
      }
    }
  );
});
